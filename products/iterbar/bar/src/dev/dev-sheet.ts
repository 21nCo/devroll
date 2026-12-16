import { PAGE_API_GLOBAL } from "@iterbar/core";
import { h } from "../dom.js";

/** How often the sheet looks for `window.__ITERBAR__.controls` until a page registers its first control. */
const CONTROLS_POLL_MS = 500;

/** Longest result text shown under a control; the rest is cut off. */
const MAX_RESULT_LENGTH = 200;

/** One control as `window.__ITERBAR__.controls.list()` describes it (see `@iterbar/controls`). */
export interface DevControlView {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly kind: string;
  readonly options?: readonly { readonly id: string; readonly label: string }[];
  readonly presets?: readonly { readonly label: string; readonly time: string }[];
  readonly state: unknown;
}

/** A control run's action log entry. */
export interface DevControlRunView {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

/** A preset run's outcome. */
export interface DevPresetRunView {
  readonly ok: boolean;
  readonly runs: readonly unknown[];
  readonly stoppedAt?: { readonly index: number; readonly control: string; readonly error: string };
}

/** The part of the page's controls API the sheet uses. */
export interface DevControlsPageApi {
  list(): readonly DevControlView[];
  run(id: string, input?: unknown): Promise<DevControlRunView>;
  subscribe(listener: (snapshot: { readonly controls: readonly DevControlView[] }) => void): () => void;
  presets(): readonly { readonly id: string; readonly label: string }[];
  runPreset(id: string): Promise<DevPresetRunView>;
  groups(): readonly string[];
  shortcut(): string | null;
}

const API_METHODS = ["list", "run", "subscribe", "presets", "runPreset", "groups", "shortcut"] as const;

/** The page's dev controls API, `window.__ITERBAR__.controls`, or `null` while the page has none. */
export function readControlsApi(target: unknown = globalThis): DevControlsPageApi | null {
  if (typeof target !== "object" || target === null) return null;
  const pageApi = (target as Record<string, unknown>)[PAGE_API_GLOBAL];
  if (typeof pageApi !== "object" || pageApi === null) return null;
  const controls = (pageApi as Record<string, unknown>).controls;
  if (typeof controls !== "object" || controls === null) return null;
  const record = controls as Record<string, unknown>;
  return API_METHODS.every((method) => typeof record[method] === "function") ? (controls as DevControlsPageApi) : null;
}

export interface DevSheetOptions {
  /** Called with the number of controls whenever it changes, and once the API is found. */
  readonly onCount: (count: number) => void;
  /** The page's controls API; the default reads `window.__ITERBAR__.controls`. */
  readonly readApi?: () => DevControlsPageApi | null;
}

interface Status {
  readonly ok: boolean;
  readonly text: string;
}

interface ControlRow {
  readonly element: HTMLElement;
  update(control: DevControlView): void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jsonText(value: unknown): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > MAX_RESULT_LENGTH ? `${text.slice(0, MAX_RESULT_LENGTH - 1)}…` : text;
}

/** What a finished run shows under its control. */
function runStatus(run: DevControlRunView): Status {
  if (!run.ok) return { ok: false, text: run.error || "The control failed." };
  return { ok: true, text: run.result === undefined || run.result === null ? "Done." : `Done: ${jsonText(run.result)}` };
}

/** `YYYY-MM-DDTHH:mm` in the page's time zone, for a `datetime-local` field. */
function localInputValue(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function timeState(state: unknown): { time: number; offset: number; frozen: boolean } | null {
  if (typeof state !== "object" || state === null) return null;
  const { time, offset, frozen } = state as Record<string, unknown>;
  const parsed = typeof time === "string" ? Date.parse(time) : Number.NaN;
  if (!Number.isFinite(parsed) || typeof offset !== "number" || typeof frozen !== "boolean") return null;
  return { time: parsed, offset, frozen };
}

/**
 * The Dev sheet: the page's dev controls, read from and run through `window.__ITERBAR__.controls`. The project's
 * presets come first, then a section per group in the configured order. Each control shows the result or error of
 * its last run under it.
 */
export class DevSheet {
  readonly element: HTMLElement;
  readonly #options: DevSheetOptions;
  readonly #message = h("p", { class: "muted", "data-role": "dev-message" }, "No dev controls on this page.");
  readonly #presetsList = h("div", { class: "dev-presets" });
  readonly #presetsStatus = h("p", { class: "dev-status", "data-role": "preset-status", role: "status", hidden: true });
  readonly #presets = h("section", { class: "dev-section", "data-role": "dev-presets", "aria-labelledby": "iterbar-dev-presets", hidden: true },
    h("h3", { class: "section-title", id: "iterbar-dev-presets" }, "Presets"), this.#presetsList, this.#presetsStatus);
  readonly #groups = h("div", { class: "dev-groups", "data-role": "dev-groups" });
  #api: DevControlsPageApi | null = null;
  #unsubscribe: (() => void) | null = null;
  #poll: ReturnType<typeof setInterval> | null = null;
  #count = -1;
  #shortcut: string | null = null;
  /** The layout last built: presets, groups and each control's definition; a change of state alone keeps it. */
  #layoutKey = "";
  readonly #rows = new Map<string, ControlRow>();
  /** The last run's result or error, per control id; kept across rebuilds. */
  readonly #statuses = new Map<string, Status>();
  /** Runs still going, per control id. */
  readonly #pending = new Map<string, number>();
  #nextId = 0;

  constructor(options: DevSheetOptions) {
    this.#options = options;
    this.element = h("section", { class: "section dev", "data-section": "dev", "aria-label": "Dev controls" },
      this.#message, this.#presets, this.#groups);
  }

  /** How many controls the page has (0 until its controls API is found). */
  get count(): number {
    return Math.max(0, this.#count);
  }

  /** The config's key combination for the sheet, or `null`. */
  get shortcut(): string | null {
    return this.#shortcut;
  }

  /** Starts following the page's controls, waiting for them when the page has none yet. */
  attach(): void {
    if (this.#api || this.#poll) return;
    if (this.#connect()) return;
    this.#poll = setInterval(() => {
      if (this.#connect() && this.#poll) {
        clearInterval(this.#poll);
        this.#poll = null;
      }
    }, CONTROLS_POLL_MS);
  }

  detach(): void {
    if (this.#poll) clearInterval(this.#poll);
    this.#poll = null;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#api = null;
  }

  #connect(): boolean {
    let api: DevControlsPageApi | null;
    try {
      api = (this.#options.readApi ?? readControlsApi)();
    } catch {
      api = null;
    }
    if (!api) return false;
    this.#api = api;
    try {
      this.#shortcut = api.shortcut();
    } catch {
      this.#shortcut = null;
    }
    try {
      this.#unsubscribe = api.subscribe((snapshot) => this.#render(snapshot.controls));
      this.#render(api.list());
    } catch (error) {
      this.#showMessage(`The page's dev controls failed: ${message(error)}`);
    }
    return true;
  }

  #showMessage(text: string): void {
    this.#message.textContent = text;
    this.#message.hidden = false;
  }

  #render(controls: readonly DevControlView[]): void {
    const api = this.#api;
    if (!api) return;
    let presets: readonly { id: string; label: string }[];
    let order: readonly string[];
    try {
      presets = api.presets();
      order = api.groups();
    } catch (error) {
      this.#showMessage(`The page's dev controls failed: ${message(error)}`);
      return;
    }
    if (controls.length !== this.#count) {
      this.#count = controls.length;
      this.#options.onCount(controls.length);
    }
    this.#message.hidden = controls.length > 0;
    if (controls.length === 0) this.#message.textContent = "No dev controls on this page.";
    const groups = [...order.filter((group) => controls.some((control) => control.group === group)),
      ...controls.map((control) => control.group).filter((group, index, all) => !order.includes(group) && all.indexOf(group) === index)];
    const key = JSON.stringify([
      presets.map((preset) => [preset.id, preset.label]),
      groups,
      controls.map((control) => [control.id, control.kind, control.label, control.group, control.options ?? null, control.presets ?? null]),
    ]);
    if (key !== this.#layoutKey) {
      this.#layoutKey = key;
      this.#build(presets, groups, controls);
    }
    for (const control of controls) this.#rows.get(control.id)?.update(control);
  }

  /** Builds the sheet again, keeping focus on the same control when it is still there. */
  #build(presets: readonly { id: string; label: string }[], groups: readonly string[], controls: readonly DevControlView[]): void {
    const focused = (this.element.getRootNode() as Document | ShadowRoot).activeElement;
    const focusKey = focused instanceof HTMLElement && this.element.contains(focused) ? focused.dataset.focusKey : undefined;
    this.#presets.hidden = presets.length === 0;
    this.#presetsList.replaceChildren(...presets.map((preset) => {
      const button = h("button", { type: "button", "data-role": "preset", "data-preset": preset.id, "data-focus-key": `preset:${preset.id}` }, preset.label);
      button.addEventListener("click", () => void this.#runPreset(preset.id, preset.label));
      return button;
    }));
    this.#rows.clear();
    this.#groups.replaceChildren(...groups.map((group) => {
      const headingId = `iterbar-dev-group-${this.#nextId++}`;
      const rows = controls.filter((control) => control.group === group).map((control) => {
        const row = this.#row(control);
        this.#rows.set(control.id, row);
        return row.element;
      });
      return h("section", { class: "dev-section dev-group", "data-role": "dev-group", "data-group": group, "aria-labelledby": headingId },
        h("h3", { class: "section-title", id: headingId }, group), ...rows);
    }));
    if (focusKey) {
      const target = [...this.element.querySelectorAll<HTMLElement>("[data-focus-key]")].find((element) => element.dataset.focusKey === focusKey);
      target?.focus();
    }
  }

  #row(control: DevControlView): ControlRow {
    const id = `iterbar-dev-control-${this.#nextId++}`;
    const status = h("p", { class: "dev-status", "data-role": "control-status", role: "status", hidden: true });
    const showStatus = () => {
      const last = this.#statuses.get(control.id);
      status.hidden = !last;
      status.textContent = last?.text ?? "";
      status.dataset.ok = String(last?.ok ?? true);
    };
    showStatus();
    const run = (input: { value: unknown } | null) => void this.#run(control.id, input, showStatus);
    const focusKey = (part: string) => `${control.id}:${part}`;
    const row = (body: Node, update: ControlRow["update"]): ControlRow => {
      const element = h("div", { class: "dev-control", "data-role": "dev-control", "data-control": control.id, "data-kind": control.kind }, body, status);
      return { element, update: (next) => { showStatus(); update(next); } };
    };

    switch (control.kind) {
      case "action": {
        const button = h("button", { type: "button", "data-role": "control-run", "data-focus-key": focusKey("run") }, control.label);
        button.addEventListener("click", () => run(null));
        return row(button, () => {});
      }
      case "select": {
        const select = h("select", { id, "data-role": "control-select", "data-focus-key": focusKey("select") },
          ...(control.options ?? []).map((option) => h("option", { value: option.id }, option.label)));
        select.addEventListener("change", () => run({ value: select.value }));
        const update = (next: DevControlView) => {
          // A choice still being applied stays shown until its run ends.
          if (!this.#pending.get(control.id) && typeof next.state === "string") select.value = next.state;
        };
        update(control);
        return row(h("div", { class: "dev-field" }, h("label", { for: id }, control.label), select), update);
      }
      case "toggle": {
        const input = h("input", { type: "checkbox", role: "switch", id, "data-role": "control-toggle", "data-focus-key": focusKey("toggle") });
        input.addEventListener("change", () => run({ value: input.checked }));
        const update = (next: DevControlView) => {
          if (!this.#pending.get(control.id)) input.checked = next.state === true;
        };
        update(control);
        return row(h("label", { class: "settings-toggle dev-toggle", for: id }, input, h("span", {}, control.label)), update);
      }
      case "value": {
        const output = h("output", { id, class: "dev-value", "data-role": "control-value" });
        const update = (next: DevControlView) => {
          output.textContent = next.state === null || next.state === undefined ? "—" : jsonText(next.state);
        };
        update(control);
        return row(h("div", { class: "dev-field" }, h("label", { for: id }, control.label), output), update);
      }
      case "time":
        return row(...this.#timeControl(control, id, run, focusKey));
      default:
        return row(h("p", { class: "muted" }, `${control.label}: this bar cannot show a "${control.kind}" control.`), () => {});
    }
  }

  /** A time control: the dev clock's state, its presets, a date-time to move to, freeze or run on, and reset. */
  #timeControl(
    control: DevControlView, id: string, run: (input: { value: unknown } | null) => void, focusKey: (part: string) => string,
  ): [Node, ControlRow["update"]] {
    const headingId = `${id}-label`;
    const clock = h("output", { class: "dev-value", "data-role": "control-time", "aria-labelledby": headingId });
    const field = h("input", { type: "datetime-local", id: `${id}-at`, "data-role": "control-time-input", "data-focus-key": focusKey("at") });
    const set = h("button", { type: "button", "data-role": "control-time-set", "data-focus-key": focusKey("set") }, "Move");
    const freeze = h("button", { type: "button", "data-role": "control-time-freeze", "data-focus-key": focusKey("freeze") }, "Freeze");
    const reset = h("button", { type: "button", "data-role": "control-time-reset", "data-focus-key": focusKey("reset") }, "Reset");
    const presets = (control.presets ?? []).map((preset, index) => {
      const button = h("button", { type: "button", "data-role": "control-time-preset", "data-focus-key": focusKey(`preset-${index}`) }, preset.label);
      button.addEventListener("click", () => run({ value: preset.time }));
      return button;
    });
    let frozen = false;
    set.addEventListener("click", () => {
      if (field.value) run({ value: field.value });
    });
    freeze.addEventListener("click", () => run({ value: { frozen: !frozen } }));
    reset.addEventListener("click", () => run(null));
    const update = (next: DevControlView) => {
      const state = timeState(next.state);
      frozen = state?.frozen ?? false;
      freeze.textContent = frozen ? "Run on" : "Freeze";
      freeze.setAttribute("aria-pressed", String(frozen));
      if (!state) {
        clock.textContent = "—";
        return;
      }
      const at = new Date(state.time).toLocaleString();
      clock.textContent = state.frozen ? `Frozen at ${at}` : state.offset === 0 ? "Real time" : `Moved to ${at}, running`;
      if (!field.matches(":focus")) field.value = localInputValue(state.time);
    };
    update(control);
    const body = h("div", { class: "dev-time", role: "group", "aria-labelledby": headingId },
      h("div", { class: "dev-field" }, h("span", { class: "dev-label", id: headingId }, control.label), clock),
      presets.length ? h("div", { class: "dev-actions", "data-role": "control-time-presets" }, ...presets) : null,
      h("div", { class: "dev-field" }, h("label", { class: "sr-only", for: `${id}-at` }, `${control.label}: move to`), field, set),
      h("div", { class: "dev-actions" }, freeze, reset));
    return [body, update];
  }

  /** Runs a control (with `input.value`, or no input) and shows its result or error under it. */
  async #run(id: string, input: { value: unknown } | null, show: () => void): Promise<void> {
    const api = this.#api;
    if (!api) return;
    this.#pending.set(id, (this.#pending.get(id) ?? 0) + 1);
    let status: Status;
    try {
      status = runStatus(input ? await api.run(id, input.value) : await api.run(id));
    } catch (error) {
      status = { ok: false, text: message(error) };
    } finally {
      const left = (this.#pending.get(id) ?? 1) - 1;
      if (left > 0) this.#pending.set(id, left);
      else this.#pending.delete(id);
    }
    this.#statuses.set(id, status);
    show();
    // The registry's state wins once no run is left: a refused or failed choice goes back to the current one.
    if (!this.#pending.get(id) && this.#api === api) {
      try {
        const control = api.list().find((entry) => entry.id === id);
        if (control) this.#rows.get(id)?.update(control);
      } catch {
        // The next snapshot brings the state.
      }
    }
  }

  async #runPreset(id: string, label: string): Promise<void> {
    const api = this.#api;
    if (!api) return;
    let status: Status;
    try {
      const result = await api.runPreset(id);
      const stop = result.stoppedAt;
      status = result.ok || !stop
        ? { ok: result.ok, text: result.ok ? `${label}: ran ${result.runs.length} ${result.runs.length === 1 ? "step" : "steps"}.` : `${label} failed.` }
        : { ok: false, text: `${label} stopped at step ${stop.index + 1} (${stop.control}): ${stop.error}` };
    } catch (error) {
      status = { ok: false, text: `${label}: ${message(error)}` };
    }
    this.#presetsStatus.hidden = false;
    this.#presetsStatus.textContent = status.text;
    this.#presetsStatus.dataset.ok = String(status.ok);
  }
}
