import { getDevControlsRegistry, registerDevControl } from "@iterbar/controls";
import type { HostScenario } from "./host.svelte";
import type { Scenario } from "./review.svelte";

// Mockup-only controls in Iterbar's Dev sheet: the review state and what Diffpanel's host reports. They are not part
// of the design, so the page itself shows only the product. The URL query (`state=`, `host=`) stays the source of
// truth: a choice in the sheet navigates, and a URL change made elsewhere (a deep link, the address bar, Back) is
// copied into the controls. `vite build` swaps in Iterbar's production module, so a production build has none.

export const SCENARIOS: { id: Scenario; label: string }[] = [
  { id: "undecided", label: "Undecided" },
  { id: "partial", label: "Partly decided" },
  { id: "stale", label: "Stale" },
  { id: "submitted", label: "Submitted" },
];

export const HOSTS: { id: HostScenario; label: string }[] = [
  { id: "cli", label: "CLI (found VS Code, Cursor and Zed)" },
  { id: "extension", label: "Extension (inside VS Code)" },
  { id: "none", label: "None found" },
];

const STATE = "mockup.state";
const HOST = "mockup.host";

/** Values each control is being synced to, in run order. A run with one of them only records the URL's value. */
const syncing = new Map<string, string[]>();
const fromSync = (id: string, value: string) => {
  const pending = syncing.get(id);
  const at = pending?.indexOf(value) ?? -1;
  if (at >= 0) pending!.splice(at, 1);
  return at >= 0;
};

export interface MockupTarget {
  /** The state and host the URL shows now. */
  state(): Scenario;
  host(): HostScenario;
  /** Navigate to the chosen state or host; a value the URL already shows changes nothing. */
  setState(state: Scenario): void;
  setHost(host: HostScenario): void;
}

/** Registers both selects, starting from the URL's values, and returns the function that unregisters them. */
export function registerMockupControls(target: MockupTarget): () => void {
  const off = [
    registerDevControl(
      { id: STATE, label: "Review state", group: "Mockup", kind: "select", options: SCENARIOS, initial: target.state() },
      (state) => {
        if (!fromSync(STATE, state)) target.setState(state as Scenario);
      },
    ),
    registerDevControl(
      { id: HOST, label: "Host", group: "Mockup", kind: "select", options: HOSTS, initial: target.host() },
      (host) => {
        if (!fromSync(HOST, host)) target.setHost(host as HostScenario);
      },
    ),
  ];
  // A re-registration keeps the state the registry remembered from the last one; the URL may have moved since.
  syncMockupControls(target.state(), target.host());
  return () => off.forEach((unregister) => unregister());
}

/**
 * Copies the URL's state and host into the controls when they differ. The registry has no way to set a select's state
 * without running it, so this runs the select, marked so its handler does not navigate: a choice queued ahead of it
 * (a script, a preset) keeps its navigation, and the hashchange that follows syncs the control to it.
 */
export function syncMockupControls(state: Scenario, host: HostScenario): void {
  const registry = getDevControlsRegistry();
  const shown = new Map(registry.list().map((c) => [c.id, c.state]));
  for (const [id, value] of [[STATE, state], [HOST, host]] as const) {
    if (!shown.has(id) || shown.get(id) === value) continue;
    syncing.set(id, [...(syncing.get(id) ?? []), value]);
    registry.run(id, value).catch(() => fromSync(id, value));
  }
}
