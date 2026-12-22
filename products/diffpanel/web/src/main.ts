import "@21n/fonts/styles.css";
import "./app.css";
import { mount } from "svelte";
import { createReviewClient } from "./lib/api";
import { createHostClient } from "./settings/api";
import type { EditorBridge } from "./open-in/model";
import { followSystem } from "./theme/appearance";
import Shell from "./shell/Shell.svelte";

declare global {
  interface Window {
    /** The extension's webview bootstrap can provide this before loading the application bundle. */
    diffpanelEditorBridge?: EditorBridge;
  }
}

followSystem();
mount(Shell, {
  target: document.getElementById("app")!,
  props: { client: createReviewClient(), hostClient: createHostClient(), editorBridge: window.diffpanelEditorBridge },
});
