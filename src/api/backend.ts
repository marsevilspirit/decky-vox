import {
  addEventListener,
  callable,
  removeEventListener,
} from "@decky/api";

import type { ControllerButtonEvent } from "../domain/pttMachine";
import { CONTROLLER_BUTTONS } from "../domain/settings";
import type { ControllerButton, Settings } from "../domain/settings";
import { asRecord, parseSnapshotResult } from "./protocol";

export const CORE_EVENT_NAME = "decky_vox_event";
export const BRIDGE_STATUS_EVENT_NAME = "decky_vox_bridge_status";
const CONTROLLER_EVENT_NAME = "decky_vox_controller";

export type BackendPhase =
  | "stopped"
  | "setup_required"
  | "ready"
  | "recording"
  | "transcribing"
  | "failed";

export interface CoreSnapshot {
  protocol_version: number;
  instance_id: string;
  seq: number;
  settings: Settings;
  phase: BackendPhase;
  enabled: boolean;
  cloud_configured: boolean;
  engine_backend: string | null;
  error: string | { code?: string; message?: string } | null;
}

export interface HelloResult {
  protocol_version: number;
  instance_id: string;
  capabilities?: readonly string[];
}

export interface CoreEvent {
  v: number;
  kind: "event";
  instance_id: string;
  seq: number;
  name: string;
  payload: unknown;
}

export interface BridgeStatus {
  bridge_instance: string;
  status: string;
  code: string;
  message?: string;
}

export interface OutputEventPayload {
  session_id: number;
  ok: boolean;
  text: string;
  error?: string | null;
  error_code?: string | null;
}

const helloCall = callable<[], unknown>("hello");
const getControllerReadyCall = callable<[], unknown>("get_controller_ready");
const getSnapshotCall = callable<[], unknown>("get_snapshot");
const updateSettingsCall = callable<[settings: Settings], unknown>("update_settings");
const setEnabledCall = callable<[enabled: boolean], unknown>("set_enabled");
const recordStartCall = callable<[sessionId: number], unknown>("record_start");
const playRecordingStartCueCall = callable<[sessionId: number], void>("play_recording_start_cue");
const recordStopCall = callable<[sessionId: number, playFeedback: boolean], unknown>("record_stop");
const cancelSessionCall = callable<[sessionId: number | null], unknown>("cancel_session");

export interface BackendClient {
  hello(): Promise<HelloResult>;
  getSnapshot(): Promise<CoreSnapshot>;
  updateSettings(settings: Settings): Promise<CoreSnapshot>;
  setEnabled(enabled: boolean): Promise<CoreSnapshot>;
  recordStart(sessionId: number): Promise<CoreSnapshot>;
  playRecordingStartCue(sessionId: number): Promise<void>;
  recordStop(sessionId: number): Promise<CoreSnapshot>;
  cancelSession(sessionId: number | null): Promise<CoreSnapshot>;
  onCoreEvent(listener: (event: CoreEvent) => void): () => void;
  onBridgeStatus(listener: (status: BridgeStatus) => void): () => void;
}

export function createBackendClient(uiSoundsEnabled: () => boolean): BackendClient {
  return {
    async hello() {
      return parseHello(await helloCall());
    },
    async getSnapshot() {
      return parseSnapshotResult(await getSnapshotCall());
    },
    async updateSettings(settings) {
      return parseSnapshotResult(await updateSettingsCall(settings));
    },
    async setEnabled(enabled) {
      return parseSnapshotResult(await setEnabledCall(enabled));
    },
    async recordStart(sessionId) {
      return parseSnapshotResult(await recordStartCall(sessionId));
    },
    async playRecordingStartCue(sessionId) {
      if (uiSoundsEnabled()) await playRecordingStartCueCall(sessionId);
    },
    async recordStop(sessionId) {
      return parseSnapshotResult(await recordStopCall(sessionId, uiSoundsEnabled()));
    },
    async cancelSession(sessionId) {
      return parseSnapshotResult(await cancelSessionCall(sessionId));
    },
    onCoreEvent(listener) {
      const registration = addEventListener<[event: unknown]>(CORE_EVENT_NAME, (raw) => {
        const event = parseCoreEvent(raw);
        if (event) listener(event);
      });
      return () => removeEventListener(CORE_EVENT_NAME, registration);
    },
    onBridgeStatus(listener) {
      const registration = addEventListener<[status: unknown]>(
        BRIDGE_STATUS_EVENT_NAME,
        (raw) => {
          const status = parseBridgeStatus(raw);
          if (status) listener(status);
        },
      );
      return () => removeEventListener(BRIDGE_STATUS_EVENT_NAME, registration);
    },
  };
}

export function registerDeckGripInput(
  handler: (event: ControllerButtonEvent) => void,
  onReady: (ready: boolean, error: string | null) => void,
) {
  let disposed = false;
  let receivedStatus = false;
  const status = (ready: boolean) =>
    onReady(ready, ready ? null : "Steam Deck back grips are unavailable");
  const registration = addEventListener<[value: unknown]>(CONTROLLER_EVENT_NAME, (value) => {
    if (disposed) return;
    const event = asRecord(value);
    if (!event) return;
    if (typeof event.ready === "boolean") {
      receivedStatus = true;
      status(event.ready);
    } else if (
      typeof event.controllerId === "number" && Number.isSafeInteger(event.controllerId)
      && typeof event.pressed === "boolean"
      && CONTROLLER_BUTTONS.includes(event.button as ControllerButton)
    ) {
      handler({
        controllerId: event.controllerId,
        button: event.button as ControllerButton,
        pressed: event.pressed,
      });
    }
  });
  void getControllerReadyCall()
    .then((ready) => { if (!disposed && !receivedStatus) status(ready === true); })
    .catch(() => { if (!disposed && !receivedStatus) status(false); });
  return {
    ready: false,
    error: null,
    dispose() {
      disposed = true;
      removeEventListener(CONTROLLER_EVENT_NAME, registration);
    },
  };
}

function parseHello(value: unknown): HelloResult {
  const raw = asRecord(value);
  if (
    !raw ||
    typeof raw.protocol_version !== "number" ||
    typeof raw.instance_id !== "string"
  ) {
    throw new Error("Backend returned an invalid hello response");
  }
  return raw as unknown as HelloResult;
}

function parseCoreEvent(value: unknown): CoreEvent | null {
  const raw = asRecord(value);
  if (
    !raw ||
    typeof raw.v !== "number" ||
    raw.kind !== "event" ||
    typeof raw.instance_id !== "string" ||
    typeof raw.seq !== "number" ||
    typeof raw.name !== "string"
  ) {
    return null;
  }
  return raw as unknown as CoreEvent;
}

function parseBridgeStatus(value: unknown): BridgeStatus | null {
  const raw = asRecord(value);
  if (
    !raw ||
    typeof raw.bridge_instance !== "string" ||
    typeof raw.status !== "string" ||
    typeof raw.code !== "string"
  ) {
    return null;
  }
  return raw as unknown as BridgeStatus;
}
