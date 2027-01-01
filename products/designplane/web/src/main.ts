import "@21n/fonts/styles.css";
import "./app.css";
import "@uifn/components/styles.css";
import { daemonHoldsKey, takePageKey } from "@devroll/local-daemon/page-key";
import { mount } from "svelte";
import App from "./App.svelte";
import { createApi } from "./lib/api";
import { createEventStream, eventsUrl } from "./lib/events";
import { createChatClient } from "./lib/iteration";
import { browserUpdateCheck } from "./lib/update";
import { createViewApi, viewKeeper, viewStorage } from "./lib/view";
import HowToOpen from "./shell/HowToOpen.svelte";
import { AppearanceState } from "./state/appearance.svelte";
import { Workspace } from "./state/workspace.svelte";
import { showTheme } from "./theme/mount";

const appearance = new AppearanceState(showTheme);
appearance.start();

const target = document.getElementById("app")!;
const key = await takePageKey();
if (key === null) {
  mount(HowToOpen, { target });
} else {
  const events = createEventStream({ url: eventsUrl(location.origin), key, proven: () => daemonHoldsKey(key) });
  // Nothing leaves the page once the connection is lost: what listens there by then may be another program.
  const send: typeof fetch = async (...request) => {
    if (events.status === "reconnecting" || events.status === "refused") throw new TypeError("The daemon is not connected");
    return fetch(...request);
  };
  const daemon = { key, fetch: send };
  const viewApi = createViewApi(daemon);
  const kept = await viewApi.load();
  const keep = viewKeeper(viewApi);
  appearance.follow(kept.appearance, keep);
  const ws = new Workspace({ api: createApi(daemon), events, client: createChatClient(events, key, send), storage: viewStorage(kept, keep), update: browserUpdateCheck() });
  mount(App, { target, props: { ws, appearance, daemon } });
}
