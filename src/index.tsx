import { definePlugin } from "@decky/api";
import { staticClasses } from "@decky/ui";
import { FaMicrophone } from "react-icons/fa";

import { createBackendClient, registerDeckGripInput } from "./api/backend";
import { createSteamTextInput } from "./runtime/controllerInput";
import { DeckyVoxRuntime } from "./runtime/deckyVoxRuntime";
import { captureSteamTarget } from "./runtime/steamFocus";
import {
  OutputCoordinator,
  createBrowserClipboardWriter,
} from "./runtime/outputCoordinator";
import { DeckyVoxPanel } from "./ui/DeckyVoxPanel";
import { installRecordingIndicator, steamUiSoundsEnabled } from "./ui/recordingIndicator";

export default definePlugin(() => {
  const output = new OutputCoordinator(
    createSteamTextInput(),
    createBrowserClipboardWriter(),
  );
  const runtime = new DeckyVoxRuntime(createBackendClient(steamUiSoundsEnabled), output, {
    captureTarget: captureSteamTarget,
    registerController: registerDeckGripInput,
  });

  // Runtime ownership is plugin-wide, so controller and output listeners keep
  // working while the quick-access panel's React tree is closed. This lifecycle
  // pattern is informed by mimed95/decky-voxtype (BSD-3-Clause).
  const removeIndicator = installRecordingIndicator(runtime);
  runtime.start();

  return {
    name: "Decky Vox",
    titleView: <div className={staticClasses.Title}>Decky Vox</div>,
    content: <DeckyVoxPanel runtime={runtime} />,
    icon: <FaMicrophone />,
    onDismount() {
      removeIndicator();
      runtime.dispose();
    },
  };
});
