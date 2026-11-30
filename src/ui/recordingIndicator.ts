import { Router } from "@decky/ui";
import type { DeckyVoxRuntime, RecordingNotice } from "../runtime/deckyVoxRuntime";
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

type IndicatorContent = number | "transcribing" | RecordingNotice;

const owner = "Decky Vox Recording";
const notificationLayer = 1;
const noticeDurationMs = 2000;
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
    const stage = Object.hasOwn(stages, content) ? content : "listening";
    const listening = stage === "listening";
    surface.dataset.phase = listening || stage === "transcribing" ? stage : "notice";
    surface.setAttribute("data-visible", "");
    const level = listening ? Number(content) / 100 : 0;
    surface.style.setProperty("--decky-vox-level", level);
    const text = "听写 · " + stages[stage];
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
  let shownNotice: RecordingNotice | null = null;
  let noticeTimer: number | undefined;

  function close() {
    const previous = indicator;
    indicator = undefined;
    try {
      previous?.close();
    } catch {
      // Steam may already have destroyed the view while changing modes.
    }
  }

  function clearNoticeTimer() {
    if (noticeTimer !== undefined) window.clearTimeout(noticeTimer);
    noticeTimer = undefined;
  }

  function refresh() {
    const status = runtime.visibleStatus();
    const state = runtime.getState();
    const finished = state.phase === "ready" || state.phase === "failed";
    const notice = finished && state.enabled &&
      state.controllerReady && state.cloudConfigured ? state.recordingNotice : null;
    if (!state.recordingNotice) shownNotice = null;
    if (!notice || notice !== shownNotice) {
      clearNoticeTimer();
      if (notice) {
        shownNotice = notice;
        noticeTimer = window.setTimeout(() => {
          noticeTimer = undefined;
          refresh();
        }, noticeDurationMs);
      }
    }

    let content: IndicatorContent | null = noticeTimer === undefined ? null : notice;
    if (status === "Recording") {
      content = state.micLevel;
    } else if (status === "Transcribing" || (state.phase === "transcribing" && state.recordingNotice)) {
      // A failed output can arrive before the final ready snapshot.
      content = "transcribing";
    }
    if (content === null) {
      close();
      unavailable = false;
      return;
    }
    try {
      const win = gameWindow();
      if (indicator && indicator.win !== win) close();
      if (!win || unavailable) return;
      if (indicator) indicator.update(content);
      else indicator = openIndicator(win, content);
      unavailable = indicator === undefined;
    } catch {
      unavailable = true;
      close();
    }
  }

  const unsubscribe = runtime.subscribe(refresh);

  return () => {
    unsubscribe();
    clearNoticeTimer();
    close();
  };
}
