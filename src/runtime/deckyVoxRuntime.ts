import type {
  BackendClient,
  BackendPhase,
  BridgeStatus,
  CoreEvent,
  CoreSnapshot,
  OutputEventPayload,
} from "../api/backend";
import { PROTOCOL_VERSION, asRecord, parseSnapshotResult } from "../api/protocol";
import { decideTranscriptOutput } from "../domain/outputPolicy";
import { PttMachine } from "../domain/pttMachine";
import type { ControllerButtonEvent, PttAction } from "../domain/pttMachine";
import {
  DEFAULT_SETTINGS,
  bindingsEqual,
  normalizeSettings,
} from "../domain/settings";
import type { OutputMode, Settings } from "../domain/settings";
import type { ControllerInputRegistration } from "./controllerInput";
import type { OutputCoordinator, OutputOutcome } from "./outputCoordinator";

export type VisibleStatus =
  | "Connecting"
  | "Stopped"
  | "Setup required"
  | "Ready"
  | "Starting"
  | "Recording"
  | "Transcribing"
  | "Failed";

export type RecordingNotice = "no-speech" | "transcription-failed" | "transcription-timeout" | "copied";

export interface RuntimeState {
  initialized: boolean;
  settings: Settings;
  phase: BackendPhase;
  enabled: boolean;
  controllerReady: boolean;
  controllerError: string | null;
  cloudConfigured: boolean;
  micLevel: number;
  lastOutcome: OutputOutcome | null;
  recordingNotice: RecordingNotice | null;
  error: string | null;
  bridgeCode: string | null;
}

interface ActiveSession {
  id: number;
  startOutputMode: OutputMode;
  isTargetCurrent: () => boolean;
  outputConsumed: boolean;
  stopRequested: boolean;
  backendSessionObserved: boolean;
  transcriptionDeadline: number;
  commandsFinished: Promise<null>;
  finishCommands: () => void;
}

type StateListener = () => void;

type ControllerRegistrar = (
  handler: (event: ControllerButtonEvent) => void,
  onReady: (ready: boolean, error: string | null) => void,
) => ControllerInputRegistration;

interface RuntimeDependencies {
  registerController: ControllerRegistrar;
  captureTarget: () => () => boolean;
}

const INITIAL_STATE: RuntimeState = {
  initialized: false,
  settings: { ...DEFAULT_SETTINGS },
  phase: "stopped",
  enabled: false,
  controllerReady: false,
  controllerError: null,
  cloudConfigured: false,
  micLevel: 0,
  lastOutcome: null,
  recordingNotice: null,
  error: null,
  bridgeCode: null,
};

// Allow time for the 30-second cloud request, recorder shutdown, and IPC.
const TRANSCRIPTION_TIMEOUT_MS = 40_000;

export class DeckyVoxRuntime {
  private state: RuntimeState = { ...INITIAL_STATE, settings: { ...DEFAULT_SETTINGS } };
  private readonly listeners = new Set<StateListener>();
  private readonly ptt = new PttMachine({
    mode: DEFAULT_SETTINGS.ptt_mode,
    primary: DEFAULT_SETTINGS.controller_primary,
    secondary: DEFAULT_SETTINGS.controller_secondary,
  });
  private controller: ControllerInputRegistration | null = null;
  private removeCoreListener: (() => void) | null = null;
  private removeBridgeListener: (() => void) | null = null;
  private currentInstanceId: string | null = null;
  private lastEventSeq = -1;
  private nextSessionId = 1;
  private currentSession: ActiveSession | null = null;
  private transcriptionTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  private autoSendAcknowledged = false;
  private commandTail: Promise<void> = Promise.resolve();
  private initializationInFlight = false;
  private retryInitializationAfterReady = false;
  private started = false;
  private disposed = false;
  private readonly registerController: ControllerRegistrar;
  private readonly captureTarget: RuntimeDependencies["captureTarget"];

  constructor(
    private readonly backend: BackendClient,
    private readonly output: OutputCoordinator,
    dependencies: RuntimeDependencies,
  ) {
    this.registerController = dependencies.registerController;
    this.captureTarget = dependencies.captureTarget;
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.removeCoreListener = this.backend.onCoreEvent((event) => this.onCoreEvent(event));
    this.removeBridgeListener = this.backend.onBridgeStatus((status) =>
      this.onBridgeStatus(status),
    );
    this.controller = this.registerController(
      (event) => this.onControllerEvent(event),
      (ready, error) => {
        if (this.disposed) return;
        if (!ready) this.cancelActiveSessionAndBackend();
        this.patchState({ controllerReady: ready, controllerError: error });
      },
    );
    this.patchState({
      controllerReady: this.controller.ready,
      controllerError: this.controller.error,
    });
    this.beginInitialize();
  }

  getState = (): RuntimeState => this.state;

  subscribe = (listener: StateListener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  visibleStatus(): VisibleStatus {
    if (!this.state.initialized && !this.state.error) return "Connecting";
    if (this.state.phase === "failed" || this.state.error || !this.state.controllerReady) {
      return "Failed";
    }
    switch (this.state.phase) {
      case "stopped":
        return "Stopped";
      case "setup_required":
        return "Setup required";
      case "ready":
        if (!this.currentSession) return "Ready";
        return this.currentSession.outputConsumed ? "Transcribing" : "Starting";
      case "recording":
        return "Recording";
      case "transcribing":
        return "Transcribing";
    }
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (this.disposed) return;
    if (!enabled) {
      this.cancelLocalSession();
      this.patchState({ enabled: false, phase: "stopped", recordingNotice: null, error: null });
      await this.serialize(async () => {
        // Disabling also cancels the active backend session.
        await this.applySnapshotResponse(this.backend.setEnabled(false));
      });
      return;
    }

    this.patchState({ error: null, bridgeCode: null });
    await this.serialize(async () => {
      await this.applySnapshotResponse(this.backend.setEnabled(true));
    });
  }

  async updateSettings(partial: Partial<Settings>): Promise<void> {
    if (this.disposed) return;
    const previous = this.state.settings;
    const updated = normalizeSettings({ ...previous, ...partial });
    if (updated.output_mode !== previous.output_mode) {
      // Enabling auto-send is not effective until a persisted core snapshot
      // acknowledges it. Disabling it is effective immediately.
      this.autoSendAcknowledged = false;
    }
    const changedBindings = !bindingsEqual(previous, updated);
    let cancelledSessionId: number | null = null;
    if (changedBindings) cancelledSessionId = this.cancelLocalSession();
    this.ptt.configure({
      mode: updated.ptt_mode,
      primary: updated.controller_primary,
      secondary: updated.controller_secondary,
    });
    this.patchState({ settings: updated, error: null });

    await this.serialize(async () => {
      if (cancelledSessionId !== null) {
        await this.applySnapshotResponse(this.backend.cancelSession(cancelledSessionId));
      }
      await this.applySnapshotResponse(this.backend.updateSettings(updated));
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const sessionId = this.cancelLocalSession();
    const controller = this.controller;
    this.controller = null;
    bestEffort(() => controller?.dispose());
    const removeCoreListener = this.removeCoreListener;
    this.removeCoreListener = null;
    bestEffort(() => removeCoreListener?.());
    const removeBridgeListener = this.removeBridgeListener;
    this.removeBridgeListener = null;
    bestEffort(() => removeBridgeListener?.());
    bestEffort(() => this.output.dispose());
    if (sessionId !== null) void this.bestEffortCancelBackend(sessionId);
    bestEffort(() => this.listeners.clear());
  }

  private async initialize(): Promise<void> {
    try {
      const hello = await this.backend.hello();
      if (hello.protocol_version !== PROTOCOL_VERSION) {
        throw new Error(
          `Protocol mismatch: frontend=${PROTOCOL_VERSION}, backend=${hello.protocol_version}`,
        );
      }
      if (this.disposed) return;
      this.currentInstanceId = hello.instance_id;
      this.lastEventSeq = -1;
      await this.applySnapshotResponse(this.backend.getSnapshot());
      this.patchState({ initialized: true, bridgeCode: null });
    } catch (error) {
      this.invalidateCore("PROTOCOL_OR_BACKEND_ERROR", errorMessage(error));
    }
  }

  private onControllerEvent(event: ControllerButtonEvent): void {
    if (this.disposed) return;
    const canStart =
      this.state.enabled &&
      this.state.phase === "ready" &&
      this.state.cloudConfigured &&
      this.currentSession === null &&
      this.state.controllerReady &&
      this.currentInstanceId !== null;
    const action = this.ptt.handle(event, canStart);
    if (action) this.handlePttAction(action);
  }

  private handlePttAction(action: PttAction): void {
    if (action.type === "start") {
      if (
        !this.state.enabled ||
        this.state.phase !== "ready" ||
        this.currentInstanceId === null ||
        this.currentSession !== null
      ) {
        this.ptt.reset();
        return;
      }
      let finishCommands!: () => void;
      const commandsFinished = new Promise<null>((resolve) => {
        finishCommands = () => resolve(null);
      });
      const session: ActiveSession = {
        id: this.nextSessionId++,
        startOutputMode:
          this.state.settings.output_mode === "steam_input_send" &&
          !this.autoSendAcknowledged
            ? "steam_input"
            : this.state.settings.output_mode,
        isTargetCurrent: this.captureTarget(),
        outputConsumed: false,
        stopRequested: false,
        backendSessionObserved: false,
        transcriptionDeadline: Infinity,
        commandsFinished,
        finishCommands,
      };
      this.currentSession = session;
      this.patchState({ lastOutcome: null, recordingNotice: null, error: null });
      void this.serialize(async () => {
        if (this.currentSession !== session) return;
        try {
          const snapshot = await Promise.race([
            this.backend.recordStart(session.id), session.commandsFinished,
          ]);
          if (!snapshot || this.currentSession !== session) return;
          this.applySnapshot(snapshot);
          if (
            snapshot.phase === "recording" &&
            this.state.phase === "recording" &&
            this.currentSession === session &&
            !session.stopRequested
          ) {
            void this.backend.playRecordingStartCue(session.id).catch(() => {});
          }
        } catch (error) {
          if (this.currentSession !== session) return;
          this.cancelLocalSession();
          this.patchState({ phase: "failed" });
          throw error;
        }
      }).catch(() => {});
      return;
    }

    const session = this.currentSession;
    if (!session) return;
    session.stopRequested = true;
    this.patchState({ phase: "transcribing" });
    void this.serialize(async () => {
      if (this.currentSession !== session) return;
      try {
        const snapshot = await Promise.race([
          this.backend.recordStop(session.id), session.commandsFinished,
        ]);
        if (snapshot && this.currentSession === session) this.applySnapshot(snapshot);
      } catch (error) {
        if (this.currentSession !== session) return;
        this.cancelLocalSession();
        this.patchState({ phase: "failed" });
        void this.bestEffortCancelBackend(session.id);
        throw error;
      }
    }).catch(() => {});
  }

  private onCoreEvent(event: CoreEvent): void {
    if (
      this.disposed ||
      event.v !== PROTOCOL_VERSION ||
      event.instance_id !== this.currentInstanceId ||
      !Number.isSafeInteger(event.seq) ||
      event.seq <= this.lastEventSeq
    ) {
      return;
    }
    this.lastEventSeq = event.seq;

    switch (event.name) {
      case "snapshot":
      case "status":
      case "phase": {
        try {
          this.applySnapshot(parseSnapshotResult(event.payload), event.seq);
        } catch (error) {
          this.invalidateCore(
            "INVALID_BACKEND_EVENT",
            `Invalid backend event: ${errorMessage(error)}`,
          );
        }
        break;
      }
      case "audio_level": {
        const meter = asRecord(event.payload);
        const session = this.currentSession;
        const level = meter?.level;
        if (
          this.state.phase === "recording" &&
          session && !session.stopRequested && meter?.session_id === session.id &&
          typeof level === "number" && Number.isInteger(level) &&
          level >= 0 && level <= 100 && level !== this.state.micLevel
        ) {
          this.patchState({ micLevel: level });
        }
        break;
      }
      case "output": {
        const payload = parseOutputPayload(event.payload);
        if (payload) void this.handleOutput(payload, event.instance_id);
        break;
      }
      case "error":
        this.applyErrorEvent(event.payload);
        break;
      default:
        // Forward-compatible: unknown protocol events do not change safety state.
        break;
    }
  }

  private onBridgeStatus(status: BridgeStatus): void {
    if (status.status === "ready" || status.status === "ok") {
      if (this.currentInstanceId === null) {
        if (this.initializationInFlight) {
          this.retryInitializationAfterReady = true;
        } else {
          this.beginInitialize();
        }
      }
      return;
    }
    this.retryInitializationAfterReady = false;
    this.invalidateCore(status.code, status.message ?? status.status);
  }

  private beginInitialize(): void {
    if (this.disposed || this.currentInstanceId !== null || this.initializationInFlight) {
      return;
    }
    this.initializationInFlight = true;
    void this.initialize().finally(() => {
      this.initializationInFlight = false;
      const retry = this.retryInitializationAfterReady;
      this.retryInitializationAfterReady = false;
      if (retry && !this.disposed && this.currentInstanceId === null) {
        this.beginInitialize();
      }
    });
  }

  private async handleOutput(payload: OutputEventPayload, instanceId: string): Promise<void> {
    const session = this.currentSession;
    if (session && payload.session_id === session.id && Date.now() >= session.transcriptionDeadline) {
      this.expireTranscription(session);
      return;
    }
    if (session && payload.session_id === session.id && !payload.ok) {
      // A failure for the active session is authoritative even if a successful
      // payload already injected text and is waiting in the auto-send delay.
      // Invalidating the session here makes that delay fail closed.
      this.cancelLocalSession();
      const noSpeech = payload.error_code === "NO_SPEECH";
      this.patchState({
        lastOutcome: noSpeech ? "No speech recognized" : "Failed",
        recordingNotice: noSpeech ? "no-speech" : "transcription-failed",
        error: noSpeech ? null : payload.error ?? "Transcription failed",
      });
      return;
    }
    const decision = decideTranscriptOutput({
      ok: payload.ok,
      rawText: payload.text,
      eventSessionId: payload.session_id,
      currentSessionId: session?.id ?? null,
      serviceEnabled: this.state.enabled,
      alreadyConsumed: session?.outputConsumed ?? false,
      sessionStartOutputMode: session?.startOutputMode ?? null,
      currentOutputMode: this.state.settings.output_mode,
      errorCode: payload.error_code,
    });

    if (decision.kind === "ignore") {
      if (session && payload.session_id === session.id && !session.outputConsumed) {
        session.outputConsumed = true;
        if (decision.reason === "empty_transcript" || decision.reason === "no_speech") {
          this.finishLocalSession(session);
          this.patchState({
            lastOutcome: "No speech recognized",
            recordingNotice: "no-speech",
            error: null,
          });
        } else if (decision.reason === "transcription_failed") {
          this.finishLocalSession(session);
          this.patchState({ lastOutcome: "Failed", error: payload.error ?? "Transcription failed" });
        }
      }
      return;
    }

    if (!session) return;
    session.outputConsumed = true;
    this.watchTranscription(session);
    const result = await this.output.execute(
      decision,
      this.state.settings.send_delay_ms,
      () =>
        !this.disposed &&
        this.state.enabled &&
        this.currentInstanceId === instanceId &&
        this.currentSession === session &&
        Date.now() < session.transcriptionDeadline &&
        session.startOutputMode === "steam_input_send" &&
        this.autoSendAcknowledged &&
        this.state.settings.output_mode === "steam_input_send" &&
        this.state.phase === "ready" &&
        this.state.error === null &&
        this.state.bridgeCode === null,
      session.isTargetCurrent,
    );
    if (this.currentSession !== session) return;
    if (Date.now() >= session.transcriptionDeadline) {
      this.expireTranscription(session);
      return;
    }
    this.finishLocalSession(session);
    this.patchState({
      lastOutcome: result.outcome,
      recordingNotice: result.outcome === "Copied to clipboard" ? "copied" : null,
      error: result.error ?? null,
    });
  }

  private applyErrorEvent(value: unknown): void {
    const payload = asRecord(value);
    const message =
      typeof payload?.message === "string"
        ? payload.message
        : typeof payload?.error === "string"
          ? payload.error
          : "Backend operation failed";
    this.cancelActiveSessionAndBackend();
    this.patchState({ error: message });
  }

  private async applySnapshotResponse(response: Promise<CoreSnapshot>): Promise<void> {
    this.applySnapshot(await response);
  }

  private applySnapshot(snapshot: CoreSnapshot, eventSeq?: number): void {
    if (snapshot.protocol_version !== PROTOCOL_VERSION) {
      throw new Error(`Protocol mismatch in snapshot: ${snapshot.protocol_version}`);
    }
    if (snapshot.instance_id !== this.currentInstanceId) return;
    const sequence = eventSeq ?? snapshot.seq;
    if (!Number.isSafeInteger(sequence) || sequence < this.lastEventSeq) return;
    this.lastEventSeq = Math.max(this.lastEventSeq, sequence);

    const settings = normalizeSettings(snapshot.settings);
    const previousPhase = this.state.phase;
    if (!bindingsEqual(this.state.settings, settings)) {
      const hadIntent = this.ptt.configure({
        mode: settings.ptt_mode,
        primary: settings.controller_primary,
        secondary: settings.controller_secondary,
      });
      if (hadIntent) {
        const sessionId = this.cancelLocalSession();
        if (sessionId !== null) void this.backend.cancelSession(sessionId).catch(() => {});
      }
    }
    const phase = normalizePhase(snapshot.phase);
    const snapshotError = snapshotErrorMessage(snapshot.error);
    this.autoSendAcknowledged = settings.output_mode === "steam_input_send";
    if (
      this.currentSession &&
      (snapshot.enabled !== true ||
        phase === "stopped" ||
        phase === "setup_required" ||
        phase === "failed" ||
        snapshotError !== null)
    ) {
      // Once an active session observes a backend terminal/error state it must
      // never become eligible for Enter again, even if a later snapshot is Ready.
      this.cancelLocalSession();
    }
    if (this.currentSession) {
      if (phase === "recording" || phase === "transcribing") {
        this.currentSession.backendSessionObserved = true;
      } else if (phase === "ready" && this.currentSession.backendSessionObserved &&
                 !this.currentSession.outputConsumed) {
        this.cancelLocalSession();
      }
    }
    if (phase === "ready" && previousPhase !== "ready" && this.currentSession === null) {
      this.ptt.reset();
    }
    const session = this.currentSession;
    const backendWorking = phase === "recording" || phase === "transcribing";
    const stopPending = session?.stopRequested && (phase === "recording" ||
      (phase === "ready" && !session.backendSessionObserved && !session.outputConsumed));
    if (backendWorking && !session && this.state.recordingNotice === "transcription-timeout") {
      return;
    }
    this.patchState({
      initialized: true,
      settings,
      phase: stopPending ? "transcribing" : phase,
      enabled: snapshot.enabled === true,
      cloudConfigured: snapshot.cloud_configured === true,
      error: snapshotError,
      bridgeCode: null,
    });
  }

  private watchTranscription(session: ActiveSession): void {
    if (this.transcriptionTimer !== undefined) return;
    session.transcriptionDeadline = Date.now() + TRANSCRIPTION_TIMEOUT_MS;
    this.transcriptionTimer = globalThis.setTimeout(
      () => this.expireTranscription(session), TRANSCRIPTION_TIMEOUT_MS,
    );
  }

  private expireTranscription(session: ActiveSession): void {
    if (this.currentSession !== session) return;
    const coreReady = this.state.phase === "ready";
    this.cancelLocalSession();
    this.patchState({
      phase: coreReady ? "ready" : "failed",
      lastOutcome: "Failed",
      recordingNotice: "transcription-timeout",
      error: "Transcription timed out",
    });
    if (!coreReady) {
      // The matching Ready event can arrive even when the cancellation RPC has no reply.
      void this.backend.cancelSession(session.id).then((snapshot) => {
        if (!this.currentSession && this.state.recordingNotice === "transcription-timeout") {
          this.applySnapshot(snapshot);
        }
      }).catch(() => {});
    }
  }

  private clearTranscriptionTimer(): void {
    globalThis.clearTimeout(this.transcriptionTimer);
    this.transcriptionTimer = undefined;
  }

  private cancelLocalSession(): number | null {
    const session = this.currentSession;
    this.clearTranscriptionTimer();
    this.currentSession = null;
    session?.finishCommands();
    bestEffort(() => this.ptt.reset());
    bestEffort(() => this.output.releaseReturn());
    return session?.id ?? null;
  }

  private async bestEffortCancelBackend(sessionId: number): Promise<void> {
    try {
      await this.backend.cancelSession(sessionId);
    } catch {
      // Local invalidation already prevents output; backend cancellation is cleanup only.
    }
  }

  private cancelActiveSessionAndBackend(): void {
    const sessionId = this.cancelLocalSession();
    if (sessionId !== null) void this.bestEffortCancelBackend(sessionId);
  }

  private finishLocalSession(session: ActiveSession): void {
    if (this.currentSession !== session) return;
    this.clearTranscriptionTimer();
    this.currentSession = null;
    session.finishCommands();
    this.ptt.reset();
  }

  private invalidateCore(code: string, message: string): void {
    this.cancelActiveSessionAndBackend();
    this.currentInstanceId = null;
    this.lastEventSeq = -1;
    this.autoSendAcknowledged = false;
    this.patchState({
      initialized: true,
      phase: "failed",
      enabled: false,
      cloudConfigured: false,
      recordingNotice: null,
      error: message,
      bridgeCode: code,
    });
  }

  private serialize(task: () => Promise<void>): Promise<void> {
    const run = this.commandTail.then(task);
    this.commandTail = run.then(
      () => undefined,
      (error: unknown) => {
        if (!this.disposed) {
          this.cancelActiveSessionAndBackend();
          this.patchState({ error: errorMessage(error) });
        }
      },
    );
    return run;
  }

  private patchState(patch: Partial<RuntimeState>): void {
    if (this.disposed) return;
    const state = { ...this.state, ...patch };
    if (state.phase !== "recording") state.micLevel = 0;
    this.state = state;
    if (state.phase === "transcribing" && this.currentSession) {
      this.watchTranscription(this.currentSession);
    }
    for (const listener of this.listeners) listener();
  }
}

function parseOutputPayload(value: unknown): OutputEventPayload | null {
  const raw = asRecord(value);
  if (
    !raw ||
    !Number.isSafeInteger(raw.session_id) ||
    typeof raw.ok !== "boolean" ||
    typeof raw.text !== "string"
  ) {
    return null;
  }
  return raw as unknown as OutputEventPayload;
}

function normalizePhase(value: unknown): BackendPhase {
  switch (value) {
    case "stopped":
    case "setup_required":
    case "ready":
    case "recording":
    case "transcribing":
    case "failed":
      return value;
    default:
      return "failed";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function snapshotErrorMessage(error: CoreSnapshot["error"]): string | null {
  if (typeof error === "string") return error;
  if (error && typeof error.message === "string") {
    return error.code ? `${error.code}: ${error.message}` : error.message;
  }
  return null;
}

function bestEffort(action: () => void): void {
  try {
    action();
  } catch {
    // Cleanup steps are isolated so one broken Decky/Steam subscription cannot
    // prevent Return release or backend session cancellation.
  }
}
