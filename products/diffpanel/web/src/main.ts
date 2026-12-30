import "@21n/fonts/styles.css";
import "./app.css";
import { daemonHoldsKey, takePageKey } from "@devroll/local-daemon/page-key";
import { mount } from "svelte";
import { createReviewClient } from "./lib/api";
import { connect, daemonFetch, downloadFromDaemon, openDaemonEvents, restorePage } from "./lib/daemon";
import { createHostClient } from "./settings/api";
import type { EditorBridge } from "./open-in/model";
import { applyAppearance, followSystem, storedAppearance } from "./theme/appearance";
import { connection } from "./shell/connection.svelte";
import HowToOpen from "./shell/HowToOpen.svelte";
import Shell from "./shell/Shell.svelte";

declare global {
  interface Window {
    /** The extension's webview bootstrap can provide this before loading the application bundle. */
    diffpanelEditorBridge?: EditorBridge;
  }
}

followSystem();
const target = document.getElementById("app")!;
// Each posted link opens a tab of its own, so all tabs of this address share the key.
const key = await takePageKey({ allTabs: true });
if (key === null) mount(HowToOpen, { target });
else {
  connect({ key, proves: () => daemonHoldsKey(key), onlost: (lost) => { connection.lost = lost; } });
  connection.links = await restorePage().then(({ links }) => links, () => "");
  applyAppearance(storedAppearance());
  const fetcher = daemonFetch as typeof fetch;
  const client = { ...createReviewClient(fetcher, openDaemonEvents), downloadExport: downloadFromDaemon };
  mount(Shell, { target, props: { client, hostClient: createHostClient(fetcher), editorBridge: window.diffpanelEditorBridge } });
}
