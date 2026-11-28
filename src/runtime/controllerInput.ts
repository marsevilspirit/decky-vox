import type { ControllerButton } from "../domain/settings";
import type { SteamTextInput } from "./outputCoordinator";

interface SteamInputApi {
  ControllerKeyboardSendText?: (text: string) => void;
  ControllerKeyboardSetKeyState?: (key: number, pressed: boolean) => void;
}

export interface ControllerInputRegistration {
  ready: boolean;
  error: string | null;
  dispose(): void;
}

function inputApi(): SteamInputApi | undefined {
  return (
    globalThis as typeof globalThis & {
      SteamClient?: { Input?: SteamInputApi };
    }
  ).SteamClient?.Input;
}

export function createSteamTextInput(): SteamTextInput {
  const initialInput = inputApi();
  return {
    sendText:
      typeof initialInput?.ControllerKeyboardSendText === "function"
        ? (text) => {
            const currentInput = inputApi();
            const sendText = currentInput?.ControllerKeyboardSendText;
            if (typeof sendText !== "function") {
              throw new Error("Steam text input API disappeared");
            }
            sendText.call(currentInput, text);
          }
        : undefined,
    setKeyState:
      typeof initialInput?.ControllerKeyboardSetKeyState === "function"
        ? (key, pressed) => {
            const currentInput = inputApi();
            const setKeyState = currentInput?.ControllerKeyboardSetKeyState;
            if (typeof setKeyState !== "function") {
              throw new Error("Steam Return key API disappeared");
            }
            setKeyState.call(currentInput, key, pressed);
          }
        : undefined,
  };
}

export function buttonLabel(button: ControllerButton | null): string {
  return button === null ? "None (single button)" : `${button} (back grip)`;
}
