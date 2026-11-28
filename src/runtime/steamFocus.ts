// This mirrors Steam's EUIComposition, which Decky does not expose at runtime.
const SteamComposition = {
  Hidden: 0,
  Notification: 1,
  Overlay: 2,
  Opaque: 3,
  OverlayKeyboard: 4,
} as const;

interface SteamWindow {
  BrowserWindow?: Window;
  History?: {
    location?: { pathname?: string; search?: string; hash?: string; key?: string };
  };
  CompositionStateStore?: {
    GetCompositionState?(): number;
    GetCurrentlyFocusedAppidSubscribableValue?(): { Value?: number };
    GetCurrentlyFocusedWindowIDSubscribableValue?(): { Value?: number };
  };
}

type SteamTarget =
  | { kind: "game"; appId: number; windowId: number }
  | { kind: "editor"; editor: Element; route: string };

function readTarget(): SteamTarget | null {
  if (typeof window === "undefined") return null;
  try {
    const instance = window.SteamUIStore?.GetFocusedWindowInstance?.() as SteamWindow | null;
    const store = instance?.CompositionStateStore;
    const mode = store?.GetCompositionState?.();
    if (
      mode === SteamComposition.Hidden ||
      mode === SteamComposition.Notification ||
      mode === SteamComposition.OverlayKeyboard
    ) {
      const appId = store?.GetCurrentlyFocusedAppidSubscribableValue?.()?.Value;
      const windowId = store?.GetCurrentlyFocusedWindowIDSubscribableValue?.()?.Value;
      if (
        !appId || appId < 0 || !Number.isSafeInteger(appId) ||
        !windowId || windowId < 0 || !Number.isSafeInteger(windowId)
      ) return null;
      return { kind: "game", appId, windowId };
    }
    if (mode !== SteamComposition.Overlay && mode !== SteamComposition.Opaque) return null;

    // The navigation context also tracks separately rendered Steam menus.
    const navigation = window.GamepadNavTree?.m_context?.m_controller ?? window.FocusNavController;
    const activeWindow: Window | undefined =
      navigation?.GetActiveContext?.()?.ActiveWindow ?? instance?.BrowserWindow;
    const document = activeWindow?.document;
    if (!document?.hasFocus()) return null;
    let editor = document.activeElement;
    while (editor?.shadowRoot?.activeElement) editor = editor.shadowRoot.activeElement;
    if (!editor?.matches(":read-write")) return null;
    const route = instance?.History?.location;
    return {
      kind: "editor",
      editor,
      route: JSON.stringify([document.URL, route?.pathname, route?.search, route?.hash, route?.key]),
    };
  } catch {
    // Steam can replace or close a window while its focus is being queried.
    return null;
  }
}

export function captureSteamTarget(): () => boolean {
  const original = readTarget();
  return () => {
    if (!original) return false;
    const current = readTarget();
    if (original.kind === "game") {
      return current?.kind === "game" &&
        current.appId === original.appId && current.windowId === original.windowId;
    }
    return current?.kind === "editor" &&
      current.editor === original.editor && current.route === original.route;
  };
}
