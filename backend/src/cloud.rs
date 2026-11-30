use serde::Deserialize;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::time::Duration;
use url::Url;
use uuid::Uuid;

pub const SAMPLE_RATE: usize = 16_000;
const MAX_CONFIG_BYTES: u64 = 8 * 1024;
const MAX_RESPONSE_BYTES: u64 = 64 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(6);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Deserialize)]
pub struct CloudConfig {
    base_url: String,
    api_key: String,
    model: String,
    #[serde(skip, default = "transcription_agent")]
    agent: ureq::Agent,
}

fn transcription_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .timeout_global(Some(REQUEST_TIMEOUT))
        .build()
        .into()
}

#[derive(Debug, thiserror::Error)]
pub enum CloudError {
    #[error("Cloud transcription returned HTTP {0}")]
    Http(u16),
    #[error("Could not reach the cloud transcription service or the request timed out")]
    Connection,
    #[error("Cloud transcription returned an invalid response")]
    Response,
}

impl CloudError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Http(401 | 403) => "CLOUD_AUTH_FAILED",
            Self::Http(429) => "CLOUD_RATE_LIMITED",
            Self::Http(_) => "CLOUD_HTTP_ERROR",
            Self::Connection => "CLOUD_CONNECTION_FAILED",
            Self::Response => "CLOUD_INVALID_RESPONSE",
        }
    }
}

impl CloudConfig {
    pub fn load(settings_dir: &Path) -> Option<Self> {
        let file = File::open(settings_dir.join("cloud.json")).ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file() || metadata.len() > MAX_CONFIG_BYTES {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o077 != 0 {
                return None;
            }
        }

        let mut config: Self = serde_json::from_reader(file.take(MAX_CONFIG_BYTES + 1)).ok()?;
        let url = Url::parse(config.base_url.trim()).ok()?;
        if url.scheme() != "https"
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        config.base_url = url.as_str().trim_end_matches('/').to_owned();
        config.api_key = config.api_key.trim().to_owned();
        config.model = config.model.trim().to_owned();
        if config.api_key.is_empty()
            || !config.api_key.bytes().all(|byte| byte.is_ascii_graphic())
            || config.model.is_empty()
            || config.model.len() > 256
            || config.model.chars().any(char::is_control)
        {
            return None;
        }
        Some(config)
    }

    pub fn transcribe(&self, pcm: &[u8], language: &str) -> Result<String, CloudError> {
        self.post(
            &format!("{}/audio/transcriptions", self.base_url),
            pcm,
            language,
        )
    }

    fn post(&self, endpoint: &str, pcm: &[u8], language: &str) -> Result<String, CloudError> {
        let boundary = Uuid::new_v4().simple().to_string();
        let mut header = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{}\r\n",
            self.model
        );
        if language == "zh" {
            header.push_str(&format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\nzh\r\n"
            ));
        }
        header.push_str(&format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"question.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
        ));
        let mut body = header.into_bytes();
        append_wav(&mut body, pcm);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

        let mut response = self
            .agent
            .post(endpoint)
            .header("Authorization", format!("Bearer {}", self.api_key))
            .header(
                "Content-Type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .send(&body)
            .map_err(|_| CloudError::Connection)?;
        if !response.status().is_success() {
            return Err(CloudError::Http(response.status().as_u16()));
        }

        #[derive(Deserialize)]
        struct Transcript {
            text: String,
        }

        let mut bytes = Vec::new();
        response
            .body_mut()
            .as_reader()
            .take(MAX_RESPONSE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| CloudError::Connection)?;
        if bytes.len() as u64 > MAX_RESPONSE_BYTES {
            return Err(CloudError::Response);
        }
        let transcript: Transcript =
            serde_json::from_slice(&bytes).map_err(|_| CloudError::Response)?;
        Ok(transcript.text.trim().to_owned())
    }
}

fn append_wav(body: &mut Vec<u8>, pcm: &[u8]) {
    let data_size = pcm.len() as u32;
    let rate = SAMPLE_RATE as u32;
    body.extend_from_slice(b"RIFF");
    body.extend_from_slice(&(36 + data_size).to_le_bytes());
    body.extend_from_slice(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    body.extend_from_slice(&rate.to_le_bytes());
    body.extend_from_slice(&(2 * rate).to_le_bytes());
    body.extend_from_slice(b"\x02\0\x10\0data");
    body.extend_from_slice(&data_size.to_le_bytes());
    body.extend_from_slice(pcm);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    #[cfg(unix)]
    #[test]
    fn only_loads_private_https_configuration() {
        use std::fs::{self, OpenOptions};
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cloud.json");
        let input =
            br#"{"base_url":"https://example.test/v1/","api_key":"example","model":"speech"}"#;
        assert!(CloudConfig::load(dir.path()).is_none());
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .unwrap()
            .write_all(input)
            .unwrap();
        assert_eq!(
            CloudConfig::load(dir.path()).unwrap().base_url,
            "https://example.test/v1"
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(CloudConfig::load(dir.path()).is_none());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(
            &path,
            br#"{"base_url":"http://example.test/v1","api_key":"example","model":"speech"}"#,
        )
        .unwrap();
        assert!(CloudConfig::load(dir.path()).is_none());
    }

    #[test]
    fn posts_wav_on_a_reused_connection_and_reports_authentication_failure() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}/v1", server.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = server.accept().unwrap();
            drop(server);
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            for (status, body, connection) in [
                ("200 OK", r#"{"text":"  今天见  "}"#, "keep-alive"),
                (
                    "401 Unauthorized",
                    r#"{"error":"sensitive detail"}"#,
                    "close",
                ),
            ] {
                let mut reader = BufReader::new(&mut stream);
                let (headers, wav) = read_request(&mut reader);
                assert!(headers.starts_with("post /v1/audio/transcriptions http/1.1"));
                assert!(headers.contains("authorization: bearer example\r\n"));
                assert!(headers.contains("content-type: multipart/form-data; boundary="));
                let riff = wav.windows(4).position(|bytes| bytes == b"RIFF").unwrap();
                assert!(
                    String::from_utf8_lossy(&wav[..riff]).contains("name=\"language\"\r\n\r\nzh")
                );
                assert!(
                    String::from_utf8_lossy(&wav[..riff]).contains("name=\"model\"\r\n\r\nspeech")
                );
                assert_eq!(&wav[riff + 8..riff + 12], b"WAVE");
                assert_eq!(&wav[riff + 24..riff + 28], &16_000_u32.to_le_bytes());
                assert_eq!(&wav[riff + 36..riff + 48], b"data\x04\0\0\0\x10\0\x20\0");
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: {connection}\r\n\r\n{body}",
                    body.len()
                )
                    .unwrap();
            }
        });
        let config = CloudConfig {
            base_url,
            api_key: "example".into(),
            model: "speech".into(),
            agent: transcription_agent(),
        };
        let pcm = b"\x10\0\x20\0";
        assert_eq!(config.transcribe(pcm, "zh").unwrap(), "今天见");
        let error = config.clone().transcribe(pcm, "zh").unwrap_err();
        assert_eq!(error.code(), "CLOUD_AUTH_FAILED");
        assert_eq!(error.to_string(), "Cloud transcription returned HTTP 401");
        server.join().unwrap();
    }

    #[test]
    fn request_deadline_limits_upload_on_a_reused_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let (release, wait) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            drop(listener);
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            read_request(&mut BufReader::new(&mut stream));
            let body = r#"{"text":"ready"}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            // Leave the pooled socket open without reading the second request.
            let _ = wait.recv_timeout(Duration::from_secs(5));
        });
        let config = CloudConfig {
            base_url,
            api_key: "example".into(),
            model: "speech".into(),
            agent: ureq::Agent::config_builder()
                .proxy(None)
                .timeout_global(Some(Duration::from_millis(250)))
                .build()
                .into(),
        };
        assert_eq!(config.transcribe(b"\x10\0", "auto").unwrap(), "ready");

        let (complete, result) = mpsc::channel();
        let request = std::thread::spawn(move || {
            // Exceed the kernel socket buffers on both supported test platforms.
            complete
                .send(config.transcribe(&vec![1; 16 * 1024 * 1024], "auto"))
                .unwrap();
        });
        let outcome = result.recv_timeout(Duration::from_secs(3));
        let _ = release.send(());
        server.join().unwrap();
        request.join().unwrap();
        assert!(
            matches!(outcome, Ok(Err(CloudError::Connection))),
            "{outcome:?}"
        );
    }

    fn read_request(reader: &mut impl BufRead) -> (String, Vec<u8>) {
        let mut headers = String::new();
        loop {
            let mut line = String::new();
            assert!(reader.read_line(&mut line).unwrap() > 0);
            if line == "\r\n" {
                break;
            }
            headers.push_str(&line.to_ascii_lowercase());
        }
        let length = headers
            .lines()
            .find_map(|line| line.strip_prefix("content-length: "))
            .unwrap()
            .parse()
            .unwrap();
        let mut wav = vec![0; length];
        reader.read_exact(&mut wav).unwrap();
        (headers, wav)
    }
}
