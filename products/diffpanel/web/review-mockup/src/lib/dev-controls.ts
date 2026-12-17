import { getDevControlsRegistry, registerDevControl } from "@iterbar/controls";
import type { HostScenario } from "./host.svelte";
import type { Scenario } from "./review.svelte";

// Mockup-only controls in Iterbar's Dev sheet: the review state and what Diffpanel's host reports. They are not part
// of the design, so the page itself shows only the product. The URL query (`state=`, `host=`) stays the source of
// truth: a choice in the sheet navigates, and a URL change made elsewhere (a deep link, the address bar, Back) is
// copied into the controls without running them. `vite build` swaps in Iterbar's production module, so a production
// build has none.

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

export interface MockupTarget {
  /** Navigate to the chosen state or host; a value the URL already shows changes nothing. */
  setState(state: Scenario): void;
  setHost(host: HostScenario): void;
}

type Option = { id: string; label: string };
interface Select {
  label: string;
  options: Option[];
  run: (value: string) => void;
  /** The latest registration's unregister function. */
  off: () => void;
}
/** The two selects while they are registered. */
const live = new Map<string, Select>();

const register = (id: string, s: Select, options: Option[], initial: string) =>
  registerDevControl({ id, label: s.label, group: "Mockup", kind: "select", options, initial }, s.run);

/**
 * Sets a select's state without running its handler. Registering an id again keeps its choice whenever the new options
 * still have it, so the select is registered once with only the wanted option, then again with all of them. Both
 * registrations happen in one task, so no run can reach the one-option registration.
 */
function setControl(id: string, value: string) {
  const s = live.get(id);
  const shown = getDevControlsRegistry().list().find((c) => c.id === id);
  if (!s || !shown || shown.state === value || !s.options.some((o) => o.id === value)) return;
  register(id, s, s.options.filter((o) => o.id === value), value);
  s.off = register(id, s, s.options, value);
}

function select(id: string, label: string, options: Option[], value: string, run: (value: string) => void) {
  const s: Select = { label, options, run, off: () => {} };
  live.set(id, s);
  s.off = register(id, s, options, value);
  // A re-registration (after a page without the controls) keeps the state the registry remembered; start from the URL.
  setControl(id, value);
}

/** Registers both selects, starting from the URL's values, and returns the function that unregisters them. */
export function registerMockupControls(target: MockupTarget, state: Scenario, host: HostScenario): () => void {
  select(STATE, "Review state", SCENARIOS, state, (v) => target.setState(v as Scenario));
  select(HOST, "Host", HOSTS, host, (v) => target.setHost(v as HostScenario));
  return () => {
    for (const id of [STATE, HOST]) live.get(id)?.off();
    live.delete(STATE);
    live.delete(HOST);
  };
}

/**
 * Copies the URL's state and host into the controls after the URL changed outside the Dev sheet (a deep link, the
 * address bar, Back). It sets the selects' states directly, so no handler runs and nothing is queued behind, or
 * ahead of, a choice made in the sheet or by a script.
 */
export function syncMockupControls(state: Scenario, host: HostScenario): void {
  setControl(STATE, state);
  setControl(HOST, host);
}
