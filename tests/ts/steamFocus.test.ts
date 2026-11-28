import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { captureSteamTarget } from "../../src/runtime/steamFocus.ts";

function steamFocusFixture(t: TestContext) {
  const editable = {
    matches: (selector: string) => selector === ":read-write",
  };
  const chat = {
    activeElement: editable,
    hasFocus: () => true,
    URL: "https://steamloopback.host/routes/login",
  };
  const main = {
    activeElement: null,
    hasFocus: () => false,
    URL: "https://steamloopback.host/index.html",
  };
  const state = { mode: 2, appId: 10, windowId: 100, activeWindow: { document: chat } };
  const route = { pathname: "/apprunning", key: "original" };
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      FocusNavController: { GetActiveContext: () => ({ ActiveWindow: state.activeWindow }) },
      SteamUIStore: {
        GetFocusedWindowInstance: () => ({
          BrowserWindow: { document: main },
          History: { location: route },
          CompositionStateStore: {
            GetCompositionState: () => state.mode,
            GetCurrentlyFocusedAppidSubscribableValue: () => ({ Value: state.appId }),
            GetCurrentlyFocusedWindowIDSubscribableValue: () => ({ Value: state.windowId }),
          },
        }),
      },
    },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  });
  return { state, route, chat };
}

test("uses the focused Quick Access editor and detects a different chat editor", (t) => {
  const { chat } = steamFocusFixture(t);
  const isTargetCurrent = captureSteamTarget();
  assert.equal(isTargetCurrent(), true);
  chat.activeElement = { ...chat.activeElement };
  assert.equal(isTargetCurrent(), false);
});

test("detects navigation even when a Steam editor is reused", (t) => {
  const { route } = steamFocusFixture(t);
  const isTargetCurrent = captureSteamTarget();
  route.key = "another route";
  assert.equal(isTargetCurrent(), false);
});

test("matches the game window across notification and keyboard composition", (t) => {
  const { state } = steamFocusFixture(t);
  state.mode = 0;
  const isTargetCurrent = captureSteamTarget();
  state.mode = 1;
  assert.equal(isTargetCurrent(), true);
  state.mode = 4;
  assert.equal(isTargetCurrent(), true);
  state.windowId += 1;
  assert.equal(isTargetCurrent(), false);
  state.windowId -= 1;
  state.appId += 1;
  assert.equal(isTargetCurrent(), false);
  state.appId -= 1;
  state.mode = 2;
  assert.equal(isTargetCurrent(), false);
});

test("an unavailable target cannot become a valid target mid-session", (t) => {
  const { state, chat } = steamFocusFixture(t);
  chat.hasFocus = () => false;
  const isUnknownEditorCurrent = captureSteamTarget();
  chat.hasFocus = () => true;
  assert.equal(isUnknownEditorCurrent(), false);

  state.mode = 0;
  state.windowId = 0;
  const isUnknownGameCurrent = captureSteamTarget();
  state.windowId = 100;
  assert.equal(isUnknownGameCurrent(), false);
});
