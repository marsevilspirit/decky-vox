use crate::cloud::{CloudConfig, SAMPLE_RATE};
use crate::process::{isolate_process, restore_host_library_path, stop_child_group};
use crate::settings::Settings;
use std::fs;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;
use uuid::Uuid;

const MAX_SAMPLES: usize = SAMPLE_RATE * 60;
const MAX_PCM_BYTES: usize = MAX_SAMPLES * 2;
const LEVEL_WINDOW_BYTES: usize = SAMPLE_RATE * 2 * 64 / 1000;
const READY_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineEvent {
    AudioLevel {
        session_id: u64,
        level: u8,
    },
    Transcribing {
        session_id: u64,
    },
    Transcription {
        session_id: u64,
        text: String,
        stop_requested: bool,
    },
    Failure {
        session_id: Option<u64>,
        code: String,
        message: String,
    },
}

#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    #[error("Configure the cloud transcription API before recording")]
    CloudNotConfigured,
    #[error("{0}")]
    Command(String),
    #[error("session {0} is not active in the engine")]
    SessionMismatch(u64),
}

impl EngineError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::CloudNotConfigured => "CLOUD_NOT_CONFIGURED",
            Self::Command(_) => "MICROPHONE_UNAVAILABLE",
            Self::SessionMismatch(_) => "STALE_SESSION",
        }
    }
}

pub trait Engine: Send {
    fn enable(&mut self, settings: &Settings) -> Result<String, EngineError>;
    fn disable(&mut self);
    fn start_recording(&mut self, session_id: u64) -> Result<(), EngineError>;
    fn stop_recording(&mut self, session_id: u64) -> Result<(), EngineError>;
}

#[derive(Default)]
struct CaptureControl {
    stop_requested: AtomicBool,
    cancelled: AtomicBool,
}

struct Capture {
    id: u64,
    recorder: Child,
    control: Arc<CaptureControl>,
}

pub struct CloudEngine {
    config: Option<CloudConfig>,
    audio_runtime_dir: PathBuf,
    events: mpsc::Sender<EngineEvent>,
    language: String,
    capture: Option<Capture>,
}

impl CloudEngine {
    pub fn new(
        config: Option<CloudConfig>,
        audio_runtime_dir: PathBuf,
        events: mpsc::Sender<EngineEvent>,
    ) -> Self {
        Self {
            config,
            audio_runtime_dir,
            events,
            language: String::new(),
            capture: None,
        }
    }
}

impl Engine for CloudEngine {
    fn enable(&mut self, settings: &Settings) -> Result<String, EngineError> {
        if self.config.is_none() {
            return Err(EngineError::CloudNotConfigured);
        }
        self.language.clone_from(&settings.language);
        Ok("cloud".into())
    }

    fn disable(&mut self) {
        if let Some(mut capture) = self.capture.take() {
            capture.control.cancelled.store(true, Ordering::Release);
            let _ = stop_child_group(&mut capture.recorder, STOP_TIMEOUT);
        }
    }

    fn start_recording(&mut self, session_id: u64) -> Result<(), EngineError> {
        let config = self.config.clone().ok_or(EngineError::CloudNotConfigured)?;
        if self.capture.is_some() {
            return Err(EngineError::Command("another capture is active".into()));
        }

        let mut command = Command::new("/usr/bin/pw-record");
        command
            .args([
                "--raw",
                "--rate",
                &SAMPLE_RATE.to_string(),
                "--channels",
                "1",
                "--format",
                "s16",
                "--latency",
                "20ms",
                "--sample-count",
                &MAX_SAMPLES.to_string(),
                "-",
            ])
            .env("XDG_RUNTIME_DIR", &self.audio_runtime_dir)
            .env("PIPEWIRE_RUNTIME_DIR", &self.audio_runtime_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        restore_host_library_path(&mut command);
        isolate_process(&mut command);
        let mut recorder = command
            .spawn()
            .map_err(|error| EngineError::Command(format!("Could not start PipeWire: {error}")))?;
        let Some(stdout) = recorder.stdout.take() else {
            let _ = stop_child_group(&mut recorder, STOP_TIMEOUT);
            return Err(EngineError::Command(
                "Microphone output is unavailable".into(),
            ));
        };
        let control = Arc::new(CaptureControl::default());
        self.capture = Some(Capture {
            id: session_id,
            recorder,
            control: control.clone(),
        });

        let events = self.events.clone();
        let language = self.language.clone();
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let worker = std::thread::Builder::new().spawn(move || {
            let mut input = BufReader::new(stdout);
            if !input.fill_buf().is_ok_and(|bytes| !bytes.is_empty()) {
                return;
            }
            if ready_tx.send(()).is_err() {
                return;
            }
            let captured = read_pcm(input, |level| {
                if !control.cancelled.load(Ordering::Acquire)
                    && !control.stop_requested.load(Ordering::Acquire)
                {
                    let _ = events.send(EngineEvent::AudioLevel { session_id, level });
                }
            });
            if control.cancelled.load(Ordering::Acquire) {
                return;
            }
            let stop_requested = control.stop_requested.load(Ordering::Acquire);
            let event = match captured {
                Ok(mut pcm) if stop_requested || pcm.len() == MAX_PCM_BYTES => {
                    let _ = events.send(EngineEvent::Transcribing { session_id });
                    pcm.truncate(pcm.len() / 2 * 2);
                    let result = if pcm.iter().all(|&byte| byte == 0) {
                        Ok(String::new())
                    } else if control.cancelled.load(Ordering::Acquire) {
                        return;
                    } else {
                        config.transcribe(&pcm, &language)
                    };
                    match result {
                        Ok(text) => EngineEvent::Transcription {
                            session_id,
                            text,
                            stop_requested,
                        },
                        Err(error) => EngineEvent::Failure {
                            session_id: Some(session_id),
                            code: error.code().into(),
                            message: error.to_string(),
                        },
                    }
                }
                _ => EngineEvent::Failure {
                    session_id: Some(session_id),
                    code: "MICROPHONE_UNAVAILABLE".into(),
                    message: "The microphone stopped during recording".into(),
                },
            };
            if !control.cancelled.load(Ordering::Acquire) {
                let _ = events.send(event);
            }
        });
        if worker.is_err() || ready_rx.recv_timeout(READY_TIMEOUT).is_err() {
            self.disable();
            return Err(EngineError::Command(
                "PipeWire did not start sending microphone audio".into(),
            ));
        }
        Ok(())
    }

    fn stop_recording(&mut self, session_id: u64) -> Result<(), EngineError> {
        let capture = self
            .capture
            .as_mut()
            .filter(|capture| capture.id == session_id)
            .ok_or(EngineError::SessionMismatch(session_id))?;
        let recorder = &mut capture.recorder;
        let stop = || EngineError::Command("Could not stop the microphone".into());
        if recorder.try_wait().map_err(|_| stop())?.is_none() {
            capture
                .control
                .stop_requested
                .store(true, Ordering::Release);
            stop_child_group(recorder, STOP_TIMEOUT).map_err(|_| stop())?;
        }
        Ok(())
    }
}

fn read_pcm(input: impl Read, mut on_level: impl FnMut(u8)) -> io::Result<Vec<u8>> {
    let mut input = input.take(MAX_PCM_BYTES as u64);
    let mut buffer = [0; 4096];
    let mut pcm = Vec::new();
    let mut measured = 0;
    loop {
        match input.read(&mut buffer) {
            Ok(0) => return Ok(pcm),
            Ok(count) => pcm.extend_from_slice(&buffer[..count]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
        let complete = pcm.len() / 2 * 2;
        if complete - measured >= LEVEL_WINDOW_BYTES {
            let window = &pcm[measured..complete];
            let power: f64 = window
                .chunks_exact(2)
                .map(|sample| f64::from(i16::from_le_bytes([sample[0], sample[1]])).powi(2))
                .sum();
            let rms = (power / (window.len() / 2) as f64).sqrt() / 32768.0;
            let db = 20.0 * rms.max(1e-5).log10();
            on_level((((db + 64.0) / 52.0).clamp(0.0, 1.0) * 100.0).round() as u8);
            measured = complete;
        }
    }
}

pub fn clean_legacy_transcripts(runtime_dir: &Path) -> io::Result<()> {
    let root = runtime_dir.join("decky-vox");
    match fs::symlink_metadata(&root) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    for session in fs::read_dir(root)? {
        let session = session?;
        if !session.file_type()?.is_dir()
            || Uuid::parse_str(&session.file_name().to_string_lossy()).is_err()
        {
            continue;
        }
        for entry in fs::read_dir(session.path())? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if entry.file_type()?.is_file()
                && (name == "idle.txt" || (name.starts_with("session-") && name.ends_with(".txt")))
            {
                fs::remove_file(entry.path())?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pcm_reader_keeps_original_audio_and_reports_silence_and_voice() {
        let mut input = vec![0; 4096];
        input.extend(4400_i16.to_le_bytes().repeat(2048));
        let mut levels = Vec::new();
        let audio = read_pcm(input.as_slice(), |level| levels.push(level)).unwrap();
        assert_eq!(audio, input);
        assert_eq!(levels.len(), 2);
        assert_eq!(levels[0], 0);
        assert!(levels[1] > 70);
    }

    #[test]
    fn startup_removes_legacy_transcript_files_in_vox_scratch_space() {
        let root = tempfile::tempdir().unwrap();
        let capture = root
            .path()
            .join("decky-vox")
            .join(Uuid::new_v4().to_string());
        fs::create_dir_all(&capture).unwrap();
        for name in ["idle.txt", "session-7.txt", "other.txt"] {
            fs::write(capture.join(name), b"test").unwrap();
        }
        clean_legacy_transcripts(root.path()).unwrap();
        assert!(!capture.join("idle.txt").exists());
        assert!(!capture.join("session-7.txt").exists());
        assert!(capture.join("other.txt").exists());
    }
}
