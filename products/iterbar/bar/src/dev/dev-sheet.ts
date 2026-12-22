import { PAGE_API_GLOBAL } from "@iterbar/core";
import { h } from "../dom.js";

/** How often the sheet looks for `window.__ITERBAR__.controls` until a page registers its first control. */
const CONTROLS_POLL_MS = 500;

/** Runs started from the sheet it remembers, to say "Run by you", as many as the page's action log keeps. */
const MINE_LIMIT = 50;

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
  /** A number or date control's bounds. */
  readonly bounds?: DevControlBoundsView;
  readonly state: unknown;
}

/** A number control's `min`, `max`, `step` and `unit`, or a date control's `min` and `max` as ISO dates. */
export interface DevControlBoundsView {
  readonly min?: number | string;
  readonly max?: number | string;
  readonly step?: number;
  readonly unit?: string;
}

/** A control run's action log entry. */
export interface DevControlRunView {
  readonly seq: number;
  readonly startSeq?: number;
  readonly id: string;
  /** The value the handler was called with. */
  readonly input?: unknown;
  readonly appliedTime?: { readonly time?: number; readonly frozen?: boolean };
  readonly resolvedTime?: number;
  readonly clockChanged?: boolean;
  /** When the run started, as an ISO 8601 timestamp. */
  readonly time?: string;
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
  log(): readonly DevControlRunView[];
  subscribe(listener: (snapshot: { readonly controls: readonly DevControlView[]; readonly log: readonly DevControlRunView[] }) => void): () => void;
  presets(): readonly { readonly id: string; readonly label: string }[];
  runPreset(id: string): Promise<DevPresetRunView>;
  groups(): readonly string[];
  shortcut(): string | null;
}

const API_METHODS = ["list", "run", "log", "subscribe", "presets", "runPreset", "groups", "shortcut"] as const;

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
  /** Called once the API is found, and whenever the number of controls or the config's shortcut changes. */
  readonly onChange: (count: number) => void;
  /** Says a run's outcome to screen readers. */
  readonly announce?: (text: string) => void;
  /** Takes focus when the focused control goes (a hot update unregistered it); returns the element that took it. */
  readonly focusFallback?: () => HTMLElement | null;
  /** The page's controls API; the default reads `window.__ITERBAR__.controls`. */
  readonly readApi?: () => DevControlsPageApi | null;
  /** Agents' runs: listed at the end of the sheet, and marked on a control whose latest run was an agent's. */
  readonly agentRuns?: {
    readonly element: HTMLElement;
    /** The mark for a control whose latest run is action log entry `seq`, or `null` when an agent did not make it. */
    mark(controlId: string, seq: number): string | null;
  };
}

export interface Status {
  readonly ok: boolean;
  readonly text: string;
  /** The action log entry it came from, or for a refused run the last entry seen when it was refused. */
  readonly seq: number;
  /** Refused before it ran, so no log entry is its own. */
  readonly refused?: boolean;
}

interface ControlRow {
  readonly element: HTMLElement;
  update(control: DevControlView): void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A value as short text: a string as it is, anything else as JSON, cut off past 200 characters. */
export function jsonText(value: unknown): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > MAX_RESULT_LENGTH ? `${text.slice(0, MAX_RESULT_LENGTH - 1)}…` : text;
}

/** Whether a preset step's entry (typed `unknown` by the page API) has the action log fields the sheet reads. */
function isRunView(value: unknown): value is DevControlRunView {
  if (typeof value !== "object" || value === null) return false;
  const run = value as Record<string, unknown>;
  return typeof run.seq === "number" && typeof run.id === "string" && typeof run.ok === "boolean";
}

/** What a finished run shows under its control. */
export function runStatus(run: DevControlRunView): Status {
  if (!run.ok) return { ok: false, text: run.error || "The control failed.", seq: run.seq };
  return { ok: true, text: run.result === undefined || run.result === null ? "Done." : `Done: ${jsonText(run.result)}`, seq: run.seq };
}

/** `YYYY-MM-DDTHH:mm` in the page's time zone, for a `datetime-local` field. */
function localInputValue(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  const year = date.getFullYear();
  // The field takes years from 0001 written with at least four digits; it cannot show an earlier one.
  if (year < 1) return "";
  return `${String(year).padStart(4, "0")}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function timeState(state: unknown): { time: number; offset: number; frozen: boolean } | null {
  if (typeof state !== "object" || state === null) return null;
  const { time, offset, frozen } = state as Record<string, unknown>;
  const parsed = typeof time === "string" ? Date.parse(time) : Number.NaN;
  if (!Number.isFinite(parsed) || typeof offset !== "number" || typeof frozen !== "boolean") return null;
  return { time: parsed, offset, frozen };
}

/** A number or date control's bounds as a short hint, such as "0 to 5000 ms, in steps of 50", or `null` without any. */
export function boundsText(kind: "number" | "date", bounds: DevControlBoundsView | undefined): string | null {
  const { min, max, step, unit } = bounds ?? {};
  const suffix = kind === "number" && unit ? ` ${unit}` : "";
  const range = kind === "date"
    ? min !== undefined && max !== undefined ? `From ${min} to ${max}` : min !== undefined ? `From ${min}` : max !== undefined ? `Until ${max}` : ""
    : min !== undefined && max !== undefined ? `${min} to ${max}${suffix}` : min !== undefined ? `At least ${min}${suffix}`
      : max !== undefined ? `At most ${max}${suffix}` : "";
  const steps = kind === "number" && step !== undefined ? `${range ? ", in" : "In"} steps of ${step}` : "";
  return range || steps ? `${range}${steps}` : null;
}

/** A key that names one focusable part of the sheet across rebuilds; ids may contain any separator, so it is JSON. */
function focusKey(...parts: string[]): string {
  return JSON.stringify(parts);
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
  readonly #presetsStatus = h("p", { class: "dev-status", "data-role": "preset-status", hidden: true });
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
  /** The highest action log entry seen. */
  #lastSeq = 0;
  /** Action log entries of runs started from this sheet, so their control can say "Run by you". */
  readonly #mine = new Set<number>();
  /** The newest action log entry per control id, apart from refused runs (never logged), for "Last run". */
  readonly #latestSeq = new Map<string, number>();
  /** Runs the sheet started and still going, per control id, oldest first, each with its input. */
  readonly #pending = new Map<string, { value: unknown }[]>();
  /** Date-times typed into a time control and not moved to yet, per control id; kept across rebuilds. */
  readonly #timeDrafts = new Map<string, string>();
  /** Numbers and dates typed and not committed yet, per kind and control id; kept across rebuilds. */
  readonly #fieldDrafts = new Map<string, { text: string; baseline: string }>();
  /** A focused part a rebuild removed, and the element that took focus instead: it comes back if the part does. */
  #lostFocus: { key: string; holder: HTMLElement | null } | null = null;
  #nextId = 0;

  constructor(options: DevSheetOptions) {
    this.#options = options;
    this.element = h("section", { class: "section dev", "data-section": "dev", "aria-label": "Dev controls" },
      this.#message, this.#presets, this.#groups, options.agentRuns?.element ?? null);
  }

  /** How many controls the page has (0 until its controls API is found). */
  get count(): number {
    return Math.max(0, this.#count);
  }

  /** The config's key combination for the sheet, or `null`. */
  get shortcut(): string | null {
    return this.#shortcut;
  }

  /** Reads the page's controls and config again, for a config set by hand, which announces nothing. */
  refresh(): void {
    const api = this.#api;
    if (!api) return;
    try {
      this.#render(api.list(), api.log());
    } catch (error) {
      this.#showMessage(`The page's dev controls failed: ${message(error)}`);
    }
  }

  /** Reads the config's shortcut again, telling the bar when it changed. */
  refreshShortcut(): void {
    const api = this.#api;
    if (!api) return;
    let shortcut: string | null;
    try {
      shortcut = api.shortcut();
    } catch {
      return;
    }
    if (shortcut === this.#shortcut) return;
    this.#shortcut = shortcut;
    this.#options.onChange(this.count);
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
      this.#unsubscribe = api.subscribe((snapshot) => this.#render(snapshot.controls, snapshot.log));
      this.#render(api.list(), api.log());
    } catch (error) {
      this.#showMessage(`The page's dev controls failed: ${message(error)}`);
    }
    return true;
  }

  #showMessage(text: string): void {
    this.#message.textContent = text;
    this.#message.hidden = false;
  }

  #render(controls: readonly DevControlView[], log: readonly DevControlRunView[]): void {
    const api = this.#api;
    if (!api) return;
    let presets: readonly { id: string; label: string }[];
    let order: readonly string[];
    let shortcut: string | null;
    try {
      presets = api.presets();
      order = api.groups();
      shortcut = api.shortcut();
    } catch (error) {
      this.#showMessage(`The page's dev controls failed: ${message(error)}`);
      return;
    }
    // The latest run of each control in the log is its status, including runs made by a preset or the daemon.
    for (const run of log) {
      if (run.seq <= this.#lastSeq) continue;
      this.#lastSeq = run.seq;
      this.#statuses.set(run.id, runStatus(run));
      this.#noteLatest(run.id, run.seq);
    }
    if (controls.length !== this.#count || shortcut !== this.#shortcut) {
      this.#count = controls.length;
      this.#shortcut = shortcut;
      this.#options.onChange(controls.length);
    }
    this.#message.hidden = controls.length > 0;
    if (controls.length === 0) this.#message.textContent = "No dev controls on this page.";
    const groups = [...order.filter((group) => controls.some((control) => control.group === group)),
      ...controls.map((control) => control.group).filter((group, index, all) => !order.includes(group) && all.indexOf(group) === index)];
    const key = JSON.stringify([
      presets.map((preset) => [preset.id, preset.label]),
      groups,
      controls.map((control) => [
        control.id, control.kind, control.label, control.group, control.options ?? null, control.presets ?? null, control.bounds ?? null,
      ]),
    ]);
    if (key !== this.#layoutKey) {
      this.#layoutKey = key;
      this.#build(presets, groups, controls);
    }
    for (const control of controls) this.#rows.get(control.id)?.update(control);
    this.#markLatest();
  }

  /** Marks the control whose run is the latest in the action log ("Last run"), so the sheet shows what ran last. */
  #markLatest(): void {
    let latest: string | null = null;
    let seq = 0;
    // The newest logged run overall, even when its control has gone: then no row is marked, rather than an older one.
    for (const [id, at] of this.#latestSeq) {
      if (at > seq) {
        seq = at;
        latest = id;
      }
    }
    for (const [id, row] of this.#rows) {
      const isLatest = id === latest;
      if (row.element.hasAttribute("data-latest") === isLatest) continue;
      row.element.toggleAttribute("data-latest", isLatest);
      const tag = row.element.querySelector<HTMLElement>(":scope > [data-role=control-meta] > [data-role=control-latest]");
      if (tag) tag.hidden = !isLatest;
    }
  }

  /** Records a logged run of a control, so "Last run" follows the log, not a refused run shown in its place. */
  #noteLatest(id: string, seq: number): void {
    if (seq > (this.#latestSeq.get(id) ?? 0)) this.#latestSeq.set(id, seq);
  }

  /** Records a run started from this sheet (directly or by a preset): its control says "Run by you". */
  #noteMine(run: DevControlRunView): void {
    this.#mine.add(run.seq);
    // Over the limit, the oldest entry goes first (a preset's steps can be recorded after later direct runs), apart
    // from one still in the page's action log or shown by a row on the sheet, so a result that can still be seen
    // keeps saying who ran it. The cache stays within the log's length plus one entry per row.
    if (this.#mine.size > MINE_LIMIT) {
      const keep = new Set([...this.#statuses].filter(([id]) => this.#rows.has(id)).map(([, status]) => status.seq));
      try {
        for (const entry of this.#api?.log() ?? []) keep.add(entry.seq);
      } catch {
        // Without the log, rows on the sheet still keep theirs.
      }
      const oldest = Math.min(...[...this.#mine].filter((seq) => seq !== run.seq && !keep.has(seq)));
      if (Number.isFinite(oldest)) this.#mine.delete(oldest);
    }
    this.#noteLatest(run.id, run.seq);
  }

  /** Builds the sheet again, keeping focus on the same part when it is still there. */
  #build(presets: readonly { id: string; label: string }[], groups: readonly string[], controls: readonly DevControlView[]): void {
    const root = this.element.getRootNode() as Document | ShadowRoot;
    const focused = root.activeElement;
    let restore: string | undefined;
    if (focused instanceof HTMLElement && this.element.contains(focused)) restore = focused.dataset.focusKey;
    else if (this.#lostFocus && focused === this.#lostFocus.holder) restore = this.#lostFocus.key;
    this.#presets.hidden = presets.length === 0;
    this.#presetsList.replaceChildren(...presets.map((preset) => {
      const button = h("button", { type: "button", "data-role": "preset", "data-preset": preset.id, "data-focus-key": focusKey("preset", preset.id) }, preset.label);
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
        h("div", { class: "dev-section-head" },
          h("h3", { class: "section-title", id: headingId }, group),
          h("span", { class: "dev-section-count", "aria-hidden": "true" }, String(rows.length))),
        ...rows);
    }));
    this.#markLatest();
    if (restore === undefined) return;
    const target = [...this.element.querySelectorAll<HTMLElement>("[data-focus-key]")].find((element) => element.dataset.focusKey === restore);
    if (target) {
      target.focus();
      this.#lostFocus = null;
    } else if (!this.#lostFocus || this.#lostFocus.key !== restore) {
      // The focused part went (a hot update unregistered its control): focus waits on the fallback, and comes back
      // to the part if it is registered again before focus moves on.
      const holder = this.#options.focusFallback?.() ?? null;
      const lost = { key: restore, holder };
      this.#lostFocus = lost;
      holder?.addEventListener("blur", () => {
        if (this.#lostFocus === lost) this.#lostFocus = null;
      }, { once: true });
    }
  }

  #row(control: DevControlView): ControlRow {
    const id = `iterbar-dev-control-${this.#nextId++}`;
    // The last run's outcome and who ran it, on one line: "Done · Run by an agent" (see #markLatest for "Last run").
    const latest = h("span", { class: "dev-latest", "data-role": "control-latest", hidden: true }, "Last run");
    const status = h("span", { class: "dev-status", "data-role": "control-status", hidden: true });
    const agentMark = h("span", { class: "muted dev-agent-mark", "data-role": "control-agent", hidden: true });
    const youMark = h("span", { class: "muted dev-agent-mark", "data-role": "control-by-you", hidden: true }, "Run by you");
    const meta = h("div", { class: "dev-meta", "data-role": "control-meta", hidden: true }, latest, status, agentMark, youMark);
    let shown: Status | undefined;
    let shownMark: string | null = null;
    const showStatus = () => {
      const last = this.#statuses.get(control.id);
      // An agent's run is marked while it is the control's latest; a refused run (not in the log) never is. A run
      // started here says so too, so the line always says who ran it when the sheet knows.
      const mark = last && !last.refused ? this.#options.agentRuns?.mark(control.id, last.seq) ?? null : null;
      if (mark !== shownMark) {
        shownMark = mark;
        agentMark.hidden = mark === null;
        agentMark.textContent = mark ?? "";
      }
      youMark.hidden = mark !== null || !last || last.refused === true || !this.#mine.has(last.seq);
      meta.hidden = !last && mark === null;
      // Written only when it changes, so unrelated snapshots leave its text (and a selection in it) alone.
      if (last?.text === shown?.text && last?.ok === shown?.ok) return;
      shown = last;
      status.hidden = !last;
      status.textContent = last?.text ?? "";
      status.title = last?.text ?? "";
      status.dataset.ok = String(last?.ok ?? true);
    };
    showStatus();
    const run = (input: { value: unknown } | null) => void this.#run(control.id, control.label, input);
    const key = (...parts: string[]) => focusKey("control", control.id, ...parts);
    /** The input of the latest run still going, which a select or toggle shows until it ends. */
    const pending = () => this.#pending.get(control.id)?.at(-1);
    const row = (body: Node, update: ControlRow["update"]): ControlRow => {
      const element = h("div", { class: "dev-control", "data-role": "dev-control", "data-control": control.id, "data-kind": control.kind }, body, meta);
      return { element, update: (next) => { showStatus(); update(next); } };
    };

    switch (control.kind) {
      case "action": {
        const button = h("button", { type: "button", "data-role": "control-run", "data-focus-key": key("run") }, control.label);
        button.addEventListener("click", () => run(null));
        return row(button, () => {});
      }
      case "select": {
        const select = h("select", { id, "data-role": "control-select", "data-focus-key": key("select") },
          ...(control.options ?? []).map((option) => h("option", { value: option.id }, option.label)));
        select.addEventListener("change", () => run({ value: select.value }));
        const update = (next: DevControlView) => {
          const waiting = pending()?.value;
          // A choice still being applied shows while the options have it; otherwise the registry's state.
          const offered = (value: unknown): value is string => typeof value === "string" && (next.options ?? []).some((option) => option.id === value);
          const value = offered(waiting) ? waiting : next.state;
          if (typeof value === "string") select.value = value;
        };
        update(control);
        return row(h("div", { class: "dev-field" }, h("label", { for: id }, control.label), select), update);
      }
      case "toggle": {
        const input = h("input", { type: "checkbox", role: "switch", id, "data-role": "control-toggle", "data-focus-key": key("toggle") });
        input.addEventListener("change", () => run({ value: input.checked }));
        const update = (next: DevControlView) => {
          const waiting = pending()?.value;
          // Only a toggle run's setting counts: a run of an earlier control under this id carries other input.
          input.checked = (typeof waiting === "boolean" ? waiting : next.state) === true;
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
        return row(...this.#timeControl(control, id, run, key));
      case "number":
      case "date":
        return row(...this.#boundedControl(control, control.kind, id, run, key, pending));
      default:
        return row(h("p", { class: "muted" }, `${control.label}: this bar cannot show a "${control.kind}" control.`), () => {});
    }
  }

  /**
   * A number field or a date picker, with its bounds under it. What is typed stays a draft until it is committed: a
   * number on `change` (Enter, leaving the field, its spin buttons or arrow keys), a date on Enter or leaving the field,
   * or at once for a date chosen without typing (from the picker). Snapshots leave a field being edited alone, and a
   * rebuild puts the draft into the new field. Committing the value the field already showed applies nothing.
   */
  #boundedControl(
    control: DevControlView, kind: "number" | "date", id: string, run: (input: { value: unknown } | null) => void,
    key: (...parts: string[]) => string, pending: () => { value: unknown } | undefined,
  ): [Node, ControlRow["update"]] {
    const bounds = control.bounds ?? {};
    const hint = boundsText(kind, bounds);
    const hintId = `${id}-bounds`;
    const field = h("input", {
      type: kind, id, "data-role": `control-${kind}`, "data-focus-key": key(kind),
      min: bounds.min === undefined ? null : String(bounds.min),
      max: bounds.max === undefined ? null : String(bounds.max),
      step: kind === "number" ? (bounds.step === undefined ? "any" : String(bounds.step)) : null,
      "aria-describedby": hint ? hintId : null,
    });
    const drafts = this.#fieldDrafts;
    const draftKey = focusKey(kind, control.id);
    /** The value the field shows when there is no draft: the state, or the input of a run still going. */
    let shown = "";
    /** The control as last shown, for redrawing the field when a commit or blur leaves it. */
    let latest = control;
    /** Keys are editing the date's parts, so a `change` is a step of the typing, not a choice. */
    let typing = false;
    const commit = () => {
      typing = false;
      const draft = drafts.get(draftKey);
      if (draft === undefined) return;
      drafts.delete(draftKey);
      // Typed and changed back to what the field showed when editing began: nothing to apply, even if the state has
      // moved on meanwhile. Otherwise an empty field (or a date not yet whole) runs with nothing, so the control
      // refuses it and says what it takes.
      const text = draft.text;
      if (text !== draft.baseline) run({ value: text === "" ? null : kind === "number" ? Number(text) : text });
      // Either way the field shows what it rests on now: the state, or the input of the run just started.
      update(latest);
    };
    field.addEventListener("input", () => {
      drafts.set(draftKey, { text: field.value, baseline: drafts.get(draftKey)?.baseline ?? shown });
    });
    field.addEventListener("keydown", (event) => {
      if (event.key === "Enter") commit();
      else if (/^(?:\d|Backspace|Delete|Arrow\w+)$/.test(event.key)) typing = true;
    });
    field.addEventListener("change", () => {
      if (kind === "number" || !typing) commit();
    });
    field.addEventListener("blur", () => {
      commit();
      update(latest);
    });
    const update = (next: DevControlView) => {
      latest = next;
      const waiting = pending()?.value;
      const value = typeof waiting === (kind === "number" ? "number" : "string") ? waiting : next.state;
      shown = typeof value === "number" || typeof value === "string" ? String(value) : "";
      const draft = drafts.get(draftKey);
      const editing = draft !== undefined && (field.getRootNode() as Document | ShadowRoot).activeElement === field;
      const text = draft?.text ?? shown;
      if (!editing && field.value !== text) field.value = text;
      const last = this.#statuses.get(control.id);
      field.setAttribute("aria-invalid", String(last?.ok === false && last.refused === true));
    };
    update(control);
    const body = h("div", { class: "dev-bounded" },
      h("div", { class: "dev-field" }, h("label", { for: id }, control.label), field,
        kind === "number" && bounds.unit ? h("span", { class: "muted", "data-role": "control-unit" }, bounds.unit) : null),
      hint ? h("p", { class: "muted dev-bounds", id: hintId, "data-role": "control-bounds" }, hint) : null);
    return [body, update];
  }

  /** A time control: the dev clock's state, its presets, a date-time to move to, freeze or run on, and reset. */
  #timeControl(
    control: DevControlView, id: string, run: (input: { value: unknown } | null) => void, key: (...parts: string[]) => string,
  ): [Node, ControlRow["update"]] {
    const headingId = `${id}-label`;
    const clock = h("output", { class: "dev-value", "data-role": "control-time", "aria-labelledby": headingId });
    const field = h("input", { type: "datetime-local", id: `${id}-at`, "data-role": "control-time-input", "data-focus-key": key("at") });
    const set = h("button", { type: "button", "data-role": "control-time-set", "data-focus-key": key("set") }, "Move");
    const freeze = h("button", { type: "button", "data-role": "control-time-freeze", "data-focus-key": key("freeze") }, "Freeze");
    const reset = h("button", { type: "button", "data-role": "control-time-reset", "data-focus-key": key("reset") }, "Reset");
    const presets = (control.presets ?? []).map((preset) => {
      // Keyed by the preset itself, so focus stays on it when a hot update reorders the presets.
      const button = h("button", { type: "button", "data-role": "control-time-preset", "data-focus-key": key("preset", preset.label, preset.time) }, preset.label);
      button.addEventListener("click", () => run({ value: preset.time }));
      return button;
    });
    let frozen = false;
    // A date-time being typed is kept until it is moved to, so snapshots and rebuilds meanwhile leave it alone.
    field.addEventListener("input", () => this.#timeDrafts.set(control.id, field.value));
    set.addEventListener("click", () => {
      if (!field.value) return;
      this.#timeDrafts.delete(control.id);
      run({ value: field.value });
    });
    freeze.addEventListener("click", () => run({ value: { frozen: !frozen } }));
    reset.addEventListener("click", () => {
      this.#timeDrafts.delete(control.id);
      run(null);
    });
    const update = (next: DevControlView) => {
      const state = timeState(next.state);
      frozen = state?.frozen ?? false;
      // The label says what pressing it does, so it carries no pressed state.
      freeze.textContent = frozen ? "Run on" : "Freeze";
      const draft = this.#timeDrafts.get(control.id);
      if (draft !== undefined) field.value = draft;
      clock.dataset.state = !state ? "" : state.frozen ? "frozen" : state.offset === 0 ? "real" : "moved";
      if (!state) {
        clock.textContent = "—";
        return;
      }
      const at = new Date(state.time).toLocaleString();
      clock.textContent = state.frozen ? `Frozen at ${at}` : state.offset === 0 ? "Real time" : `Moved to ${at}, running`;
      if (draft === undefined) field.value = localInputValue(state.time);
    };
    update(control);
    // The label with what acts on the clock as it is (freeze or run on, reset), the clock itself, its presets, then a
    // date-time to move to.
    const body = h("div", { class: "dev-time", role: "group", "aria-labelledby": headingId },
      h("div", { class: "dev-field dev-time-head" }, h("span", { class: "dev-label", id: headingId }, control.label),
        h("div", { class: "dev-actions" }, freeze, reset)),
      clock,
      presets.length ? h("div", { class: "dev-actions", "data-role": "control-time-presets" }, ...presets) : null,
      h("div", { class: "dev-field" }, h("label", { class: "sr-only", for: `${id}-at` }, `${control.label}: move to`), field, set));
    return [body, update];
  }

  /** Runs a control (with `input.value`, or no input) and shows its result or error under it. */
  async #run(id: string, label: string, input: { value: unknown } | null): Promise<void> {
    const api = this.#api;
    if (!api) return;
    // Each run is its own entry, removed when it settles, so a refused run never stands in for one still going.
    const entry = { value: input?.value };
    this.#pending.set(id, [...this.#pending.get(id) ?? [], entry]);
    let status: Status;
    try {
      const ran = input ? await api.run(id, input.value) : await api.run(id);
      this.#noteMine(ran);
      status = runStatus(ran);
    } catch (error) {
      // Refused before it ran, so the log has no entry: it shows until the control runs again.
      status = { ok: false, text: message(error), seq: this.#lastSeq, refused: true };
    } finally {
      const left = (this.#pending.get(id) ?? []).filter((candidate) => candidate !== entry);
      if (left.length) this.#pending.set(id, left);
      else this.#pending.delete(id);
    }
    const current = this.#statuses.get(id);
    // A later run (a preset's, or this control's next) already reported keeps its place.
    if (!current || current.seq <= status.seq) this.#statuses.set(id, status);
    this.#markLatest();
    this.#options.announce?.(`${label}: ${status.text}`);
    if (this.#api !== api) return;
    // The registry's state wins once no run is left: a refused or failed choice goes back to the current one.
    this.#refreshRows(api, id);
  }

  /** Shows the registry's current state and each run's outcome in the rows (one control's, or every control's). */
  #refreshRows(api: DevControlsPageApi, only?: string): void {
    if (this.#api !== api) return;
    try {
      for (const control of api.list()) if (only === undefined || control.id === only) this.#rows.get(control.id)?.update(control);
    } catch {
      // The next snapshot brings the state.
    }
    this.#markLatest();
  }

  async #runPreset(id: string, label: string): Promise<void> {
    const api = this.#api;
    if (!api) return;
    let status: { ok: boolean; text: string };
    try {
      const result = await api.runPreset(id);
      // Each step that ran is in the log; its control shows the outcome and "Run by you", like a direct run.
      for (const ran of result.runs) {
        if (!isRunView(ran)) continue;
        this.#noteMine(ran);
        const current = this.#statuses.get(ran.id);
        // A refusal made while the preset ran carries the same seq and is newer, so it stays.
        if (!current || current.seq < ran.seq || (current.seq === ran.seq && !current.refused)) this.#statuses.set(ran.id, runStatus(ran));
      }
      if (result.runs.length) this.#refreshRows(api);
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
    this.#options.announce?.(status.text);
  }
}
