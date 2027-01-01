/** The owner's view settings, kept with the project: the canvas has a new address, and so an empty browser storage, at each start. */
import { designplaneEndpoints, viewSettingsSchema, type ViewSettings } from "@designplane/core";
import { daemonCaller, read, type ApiOptions } from "./api";

export type ViewApi = ReturnType<typeof createViewApi>;
export type KeepView = (change: ViewSettings) => void;

export function createViewApi(options: ApiOptions) {
  const call = daemonCaller(options);
  const callLeaving = daemonCaller({ ...options, fetch: (url, init) => (options.fetch ?? fetch)(url, { ...init, keepalive: true }) });
  return {
    /** Nothing when the daemon has none or does not answer: the canvas then starts with its defaults. */
    load: (): Promise<ViewSettings> => call(designplaneEndpoints.getView).then(({ status, body }) => read(viewSettingsSchema, body, "view", status)).catch(() => ({})),
    /** `leaving`: the request outlives the page. */
    save: async (change: ViewSettings, leaving?: true): Promise<void> => { await (leaving ? callLeaving : call)(designplaneEndpoints.setView, change); },
  };
}

/** Sends changes one request at a time, so a drag sends the last width and not each one. What the daemon does not have yet leaves with the page. */
export function viewKeeper(api: ViewApi): KeepView {
  let unsaved: ViewSettings = {}; // Never in the browser's storage: a later program at this address could read it.
  let waiting: ViewSettings | null = null;
  let sending = false;
  window.addEventListener("pagehide", () => {
    if (Object.keys(unsaved).length > 0) void api.save(unsaved, true).catch(() => undefined);
  });
  return async (change) => {
    unsaved = { ...unsaved, ...change };
    waiting = { ...waiting, ...change };
    if (sending) return;
    sending = true;
    while (waiting !== null) {
      const next: ViewSettings = waiting;
      waiting = null;
      const saved = await api.save(next).then(() => true, () => false);
      if (saved) unsaved = Object.fromEntries(Object.entries(unsaved).filter(([name, value]) => next[name as keyof ViewSettings] !== value));
    }
    sending = false;
  };
}

/** The settings as the storage the workspace reads and writes: each under its name, as JSON. */
export function viewStorage(kept: ViewSettings, keep: KeepView): Pick<Storage, "getItem" | "setItem"> {
  const values = new Map(Object.entries(kept).map(([name, value]) => [name, JSON.stringify(value)]));
  return {
    getItem: (name) => values.get(name) ?? null,
    setItem(name, value) {
      values.set(name, value);
      keep({ [name]: JSON.parse(value) as unknown });
    },
  };
}
