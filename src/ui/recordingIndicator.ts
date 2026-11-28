import { Router } from "@decky/ui";
import type { DeckyVoxRuntime } from "../runtime/deckyVoxRuntime";
import {
  voiceFeedbackStages,
  voiceFeedbackStyles,
  voiceFeedbackWave,
} from "./voiceFeedback";

type Browser = {
  LoadURL(url: string): void;
  SetBounds(x: number, y: number, width: number, height: number): void;
  SetBlockInput(blocked: boolean): void;
  SetVisible(visible: boolean): void;
};

type SteamGameWindow = {
  BrowserWindow: Window & {
    settingsStore?: { clientSettings?: { enable_ui_sounds?: boolean } };
  };
  CompositionStateStore?: {
    AddMinimumCompositionStateRequest(layer: number, name: string): void;
    RemoveMinimumCompositionStateRequest(layer: number, name: string): void;
  };
  CreateBrowserView?(name: string, options: { bTransparent: boolean }): {
    GetBrowser(): Browser;
    Destroy(): void;
  };
};

type IndicatorContent = number | "transcribing";

const owner = "Decky Vox Recording";
const notificationLayer = 1;
const page = "data:text/html;charset=utf-8," + encodeURIComponent(`
<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Decky Vox</title>
<style>${voiceFeedbackStyles}</style>
<div id="decky-vox-voice">
  <section class="decky-vox-card" aria-label="Decky Vox">
    <div class="decky-vox-header">
      ${voiceFeedbackWave}
      <span class="decky-vox-step" role="status"></span>
    </div>
  </section>
</div>
<script>
  const surface = document.getElementById("decky-vox-voice");
  const step = surface.querySelector(".decky-vox-step");
  const stages = ${JSON.stringify(voiceFeedbackStages)};

  function draw() {
    const content = location.hash.slice(1);
    if (!content) return;
    const phase = content === "transcribing" ? "transcribing" : "listening";
    surface.dataset.phase = phase;
    surface.setAttribute("data-visible", "");
    const level = phase === "listening" ? Number(content) / 100 : 0;
    surface.style.setProperty("--decky-vox-level", level);
    const text = "听写 · " + stages[phase];
    if (step.textContent !== text) step.textContent = text;
  }

  addEventListener("hashchange", draw);
  draw();
</script>
</html>`);

function gameWindow(): SteamGameWindow | undefined {
  return Router?.WindowStore?.GamepadUIMainWindowInstance as SteamGameWindow | undefined;
}

export function steamUiSoundsEnabled(): boolean {
  try {
    const sharedWindow = window as SteamGameWindow["BrowserWindow"];
    return (
      sharedWindow.settingsStore?.clientSettings?.enable_ui_sounds ??
      gameWindow()?.BrowserWindow?.settingsStore?.clientSettings?.enable_ui_sounds ??
      false
    );
  } catch {
    return false;
  }
}

function openIndicator(win: SteamGameWindow, content: IndicatorContent) {
  const composition = win.CompositionStateStore;
  if (!composition || !win.CreateBrowserView) return undefined;
  const view = win.CreateBrowserView("decky-vox-recording", { bTransparent: true });
  let browser: Browser;
  try {
    browser = view.GetBrowser();
  } catch {
    view.Destroy();
    return undefined;
  }
  let requested = false;
  let previous = content;
  let width = 0;
  let height = 0;
  function position() {
    const { innerWidth, innerHeight } = win.BrowserWindow;
    if (width !== innerWidth || height !== innerHeight) {
      browser.SetBounds(0, 0, innerWidth, innerHeight);
      width = innerWidth;
      height = innerHeight;
    }
  }
  function close() {
    try {
      browser.SetVisible(false);
    } finally {
      try {
        if (requested) composition!.RemoveMinimumCompositionStateRequest(notificationLayer, owner);
      } finally {
        view.Destroy();
      }
    }
  }
  try {
    browser.SetBlockInput(true);
    position();
    browser.LoadURL(page + "#" + content);
    composition.AddMinimumCompositionStateRequest(notificationLayer, owner);
    requested = true;
    browser.SetVisible(true);
  } catch {
    close();
    return undefined;
  }
  return {
    win,
    close,
    update(content: IndicatorContent) {
      position();
      if (content !== previous) {
        previous = content;
        browser.LoadURL(page + "#" + content);
      }
    },
  };
}

export function installRecordingIndicator(runtime: DeckyVoxRuntime): () => void {
  let indicator: ReturnType<typeof openIndicator>;
  let unavailable = false;

  function close() {
    const previous = indicator;
    indicator = undefined;
    try {
      previous?.close();
    } catch {
      // Steam may already have destroyed the view while changing modes.
    }
  }

  const unsubscribe = runtime.subscribe(() => {
    const status = runtime.visibleStatus();
    if (status !== "Recording" && status !== "Transcribing") {
      close();
      unavailable = false;
      return;
    }
    try {
      const win = gameWindow();
      if (indicator && indicator.win !== win) close();
      if (!win || unavailable) return;
      const content = status === "Transcribing" ? "transcribing" : runtime.getState().micLevel;
      if (indicator) indicator.update(content);
      else indicator = openIndicator(win, content);
      unavailable = indicator === undefined;
    } catch {
      unavailable = true;
      close();
    }
  });

  return () => {
    unsubscribe();
    close();
  };
}
