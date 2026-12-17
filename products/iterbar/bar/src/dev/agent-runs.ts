import { SCHEMA_VERSION, type ControlsRequest, type PageMessage } from "@iterbar/core";
import { h } from "../dom.js";
import {
  jsonText, readControlsApi, runStatus, type DevControlBoundsView, type DevControlsPageApi, type DevControlView,
} from "./dev-sheet.js";

/** Agent runs the Dev sheet lists, newest first. */
export const RECENT_AGENT_RUNS = 10;

/** Most agent runs remembered by action log `seq`, as many as the page's action log keeps. */
const AGENT_SEQ_LIMIT = 50;

/** Longest error message an answer carries, as the daemon's schema allows. */
const MAX_ERROR_LENGTH = 2000;

/** Largest serialized `input`, `result` or `state` a run's answer carries, as much as the daemon stores of one. */
export const MAX_ANSWER_VALUE_BYTES = 8 * 1024;

/** Largest answer sent; the daemon closes a socket whose message passes 32 MiB, so a larger one is refused here. */
export const MAX_ANSWER_BYTES = 30 * 1024 * 1024;

/**
 * Longest a new hello waits for agent runs to answer: about as long as the daemon waits for an answer, after which it
 * has given up on the run anyway.
 */
export const HELLO_HOLD_MS = 10_000;

/** Longest id or label the daemon's control list takes; longer presets and groups are left out of the list. */
const MAX_WIRE_TEXT = 200;

/** Most controls, groups or presets the daemon's control list takes. */
const MAX_WIRE_ITEMS = 256;

/** A control run an agent asked for through the daemon, as the Dev sheet lists it. */
export interface AgentRun {
  readonly controlId: string;
  /** The control's label when it ran, or its id when the page does not declare it. */
  readonly label: string;
  /** The agent's name from its MCP client info; `null` when it gave none or the daemon does not pass it on. */
  readonly agent: string | null;
  readonly ok: boolean;
  /** The result or error, for the list. */
  readonly text: string;
  /** When the page answered, as an ISO 8601 timestamp. */
  readonly time: string;
  /** The run's action log entry; `null` for a run refused before it ran. */
  readonly seq: number | null;
}

export interface AgentRunsOptions {
  /** Sends a message on the daemon connection; returns whether it went out. */
  readonly send: (message: PageMessage) => boolean;
  /** The page's URL as the daemon knows it, or `null` when it is not http or https. */
  readonly pageUrl: () => string | null;
  /**
   * The page's full location, fragment included; a change registers the page anew even where `pageUrl` stays the same
   * (a hash route). Defaults to `pageUrl`.
   */
  readonly location?: () => string | null;
  /** Called after each agent run, so the sheet shows it. */
  readonly onRun?: (run: AgentRun) => void;
  /** The page's controls API; the default reads `window.__ITERBAR__.controls`. */
  readonly readApi?: () => DevControlsPageApi | null;
  /** Wall clock in epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
}

type Answer = { readonly result: unknown } | { readonly error: { readonly code: string; readonly message: string } };

class Refusal extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The registry's own error code (such as `invalid_option`), or `internal` for anything else the page threw. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : "internal";
}

const utf8 = new TextEncoder();

/** A run's value as the answer carries it: a larger one is replaced by the marker the daemon stores in its place. */
function bounded(value: unknown): unknown {
  if (value === undefined) return undefined;
  const bytes = utf8.encode(JSON.stringify(value)).length;
  return bytes <= MAX_ANSWER_VALUE_BYTES ? value : { "iterbar.truncated": true, bytes };
}

const fits = (text: string) => text.length > 0 && text.length <= MAX_WIRE_TEXT;

/** A new registration id: random, since the page may not be a secure context (no `crypto.randomUUID`). */
function newPageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `pg_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** How a sheet names an agent: by the name it gave, or generically. */
export function agentLabel(agent: string | null): string {
  const name = agent?.trim();
  return name ? name : "an agent";
}

/** A control as the daemon's list carries it: its definition without the handler, and its state. */
function controlInfo(control: DevControlView) {
  return {
    id: control.id,
    label: control.label,
    group: control.group,
    kind: control.kind,
    ...(control.options ? { options: control.options.map((option) => ({ id: option.id, label: option.label })) } : {}),
    ...(control.bounds ? { bounds: boundsInfo(control.bounds) } : {}),
    state: control.state === undefined ? null : control.state,
  };
}

/** A number or date control's bounds, with only the fields the daemon's list takes. */
function boundsInfo(bounds: DevControlBoundsView): DevControlBoundsView {
  const limit = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value
    : typeof value === "string" && value.length <= 32 ? value : undefined;
  const entries = {
    min: limit(bounds.min),
    max: limit(bounds.max),
    step: typeof bounds.step === "number" && Number.isFinite(bounds.step) ? bounds.step : undefined,
    unit: typeof bounds.unit === "string" && bounds.unit.length <= 32 ? bounds.unit : undefined,
  };
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

/**
 * The page's controls, groups and presets as the daemon's list takes them. The registry bounds controls itself; the
 * config's groups and presets are not bounded there, so one the list cannot carry is left out rather than making the
 * daemon refuse the whole list (agents do not run presets).
 */
function controlsList(api: DevControlsPageApi) {
  return {
    controls: api.list().slice(0, MAX_WIRE_ITEMS).map(controlInfo),
    groups: api.groups().filter(fits).slice(0, MAX_WIRE_ITEMS),
    presets: api.presets().filter(({ id, label }) => fits(id) && fits(label)).slice(0, MAX_WIRE_ITEMS).map(({ id, label }) => ({ id, label })),
  };
}

/**
 * Agents' control requests on the daemon connection. The page says hello once it has controls (again after each
 * reconnect or navigation), then answers the list, run and state requests the daemon relays through the page's
 * controls registry. A request for an earlier registration of the page, or for a control the page does not declare,
 * is refused without calling any handler. Each run is remembered with the agent that asked for it, so the Dev sheet
 * marks the control and lists the recent runs.
 */
export class AgentRuns {
  readonly element: HTMLElement;
  readonly #options: AgentRunsOptions;
  readonly #list = h("ol", { class: "dev-agent-runs", "data-role": "agent-runs-list" });
  /** The registration the daemon knows this page by; `null` until a hello went out on the current connection. */
  #registration: { readonly pageId: string; readonly pageUrl: string; readonly location: string } | null = null;
  #runs: AgentRun[] = [];
  /**
   * Agent runs on the current connection whose answer has not gone out; a new hello waits for them (at most
   * {@link HELLO_HOLD_MS}), or the daemon would drop their answers. A new connection starts a new set.
   */
  #holds = new Set<object>();
  /** A hello was asked for while runs were going; it goes out once they end or the wait is over. */
  #announceLater = false;
  #holdTimer: ReturnType<typeof setTimeout> | null = null;
  /** The page moved since it registered: no request runs until it registers again, even if it moved back. */
  #moved = false;
  /** The latest agent run of each control, so the next one starts only once it ended. */
  readonly #chains = new Map<string, Promise<unknown>>();
  /** The latest agent run of each control that reached its handler, by control id. */
  readonly #marks = new Map<string, { readonly seq: number; readonly agent: string | null }>();
  /** The action log `seq` of the latest agent runs that reached their handler, oldest first. */
  readonly #agentSeqs = new Set<number>();

  constructor(options: AgentRunsOptions) {
    this.#options = options;
    this.element = h("section", { class: "dev-section", "data-role": "agent-runs", "aria-labelledby": "iterbar-dev-agent-runs", hidden: true },
      h("h3", { class: "section-title", id: "iterbar-dev-agent-runs" }, "Agent runs"), this.#list);
  }

  /** The recent agent runs, newest first. */
  get runs(): readonly AgentRun[] {
    return this.#runs;
  }

  /** The connection (re)opened: the daemon knows no registration of this page on it yet. */
  connected(): void {
    this.#reset();
    this.announce();
  }

  /** The connection closed or changed: requests made on it are no longer this page's to answer. */
  disconnected(): void {
    this.#reset();
  }

  /** Forgets the registration and stops waiting for runs made on an earlier connection: their answers go nowhere. */
  #reset(): void {
    this.#registration = null;
    this.#moved = false;
    this.#chains.clear();
    this.#holds = new Set();
    this.#announceLater = false;
    if (this.#holdTimer) clearTimeout(this.#holdTimer);
    this.#holdTimer = null;
  }

  /**
   * Tells the daemon this page has controls, unless it already knows this page at its current location. Called when
   * the connection opens, when the page's controls appear and when the page navigates. While an agent run is going
   * (its handler may itself change the URL) the hello waits until the run's answer is sent: a hello ends the requests
   * the daemon has pending on this page. Requests arriving meanwhile for a page that moved are refused.
   */
  announce(): void {
    const pageUrl = this.#options.pageUrl();
    const location = this.#location();
    if (this.#registration && location !== this.#registration.location) this.#moved = true;
    if (this.#holds.size > 0) {
      this.#announceLater = true;
      this.#holdTimer ??= setTimeout(() => {
        this.#holdTimer = null;
        this.#holds = new Set();
        this.#flush();
      }, HELLO_HOLD_MS);
      return;
    }
    if (pageUrl === null || location === null || (!this.#moved && location === this.#registration?.location) || !this.#hasControls()) return;
    const pageId = newPageId();
    if (this.#options.send({ schemaVersion: SCHEMA_VERSION, type: "controls.page", pageUrl, pageId })) {
      this.#registration = { pageId, pageUrl, location };
      this.#moved = false;
      // Runs of the new registration never wait behind one made for an earlier one.
      this.#chains.clear();
    }
  }

  /** Sends a held hello once nothing holds it any more. */
  #flush(): void {
    if (this.#holds.size > 0 || !this.#announceLater) return;
    this.#announceLater = false;
    if (this.#holdTimer) clearTimeout(this.#holdTimer);
    this.#holdTimer = null;
    this.announce();
  }

  #location(): string | null {
    return (this.#options.location ?? this.#options.pageUrl)();
  }

  /** Whether the page has controls now: an API left with none does not make the page the agents' default. */
  #hasControls(): boolean {
    try {
      return (this.#api()?.list().length ?? 0) > 0;
    } catch {
      return false;
    }
  }

  /** Refuses a request for a registration the page no longer has: it navigated, reloaded or reconnected since. */
  #checkRegistration(request: ControlsRequest): void {
    const registration = this.#registration;
    if (!registration || this.#moved || request.pageId !== registration.pageId || request.pageUrl !== registration.pageUrl
      || this.#options.pageUrl() !== registration.pageUrl || this.#location() !== registration.location) {
      throw new Refusal("page_changed", "The page navigated or reloaded since the request was made");
    }
  }

  /** The text marking a control the agent ran: when its latest run (action log entry `seq`) was an agent's. */
  mark(controlId: string, seq: number): string | null {
    const mark = this.#marks.get(controlId);
    return mark && mark.seq === seq ? `Run by ${agentLabel(mark.agent)}` : null;
  }

  /** Whether the run with action log entry `seq` was one an agent asked for, for a comment's dev-state snapshot. */
  ranByAgent(seq: number): boolean {
    return this.#agentSeqs.has(seq);
  }

  /** Answers one request from the daemon. */
  async handle(request: ControlsRequest): Promise<void> {
    const holds = this.#holds;
    const hold = {};
    if (request.op === "run") holds.add(hold);
    try {
      let message = JSON.stringify({ schemaVersion: SCHEMA_VERSION, type: "controls.response", requestId: request.requestId, ...await this.#answer(request) });
      if (utf8.encode(message).length > MAX_ANSWER_BYTES) {
        message = JSON.stringify({
          schemaVersion: SCHEMA_VERSION, type: "controls.response", requestId: request.requestId,
          error: { code: "too_large", message: `The page's answer to the ${request.op} request is larger than the daemon takes` },
        });
      }
      this.#options.send(JSON.parse(message) as PageMessage);
    } finally {
      holds.delete(hold);
      this.#flush();
    }
  }

  #api(): DevControlsPageApi | null {
    try {
      return (this.#options.readApi ?? readControlsApi)();
    } catch {
      return null;
    }
  }

  async #answer(request: ControlsRequest): Promise<Answer> {
    try {
      this.#checkRegistration(request);
      const api = this.#api();
      if (!api) throw new Refusal("no_controls", "The page has no dev controls");
      switch (request.op) {
        case "list":
          return { result: controlsList(api) };
        case "state": {
          const controls = api.list();
          if (request.controlId === undefined) return { result: { states: controls.map(({ id, state }) => ({ id, state: state ?? null })) } };
          const control = this.#declared(controls, request.controlId);
          return { result: { states: [{ id: control.id, state: control.state ?? null }] } };
        }
        case "run":
          return { result: await this.#run(api, request) };
      }
    } catch (error) {
      const code = error instanceof Refusal ? error.code : errorCode(error);
      return { error: { code, message: errorMessage(error).slice(0, MAX_ERROR_LENGTH) } };
    }
  }

  #declared(controls: readonly DevControlView[], id: string): DevControlView {
    const control = controls.find((candidate) => candidate.id === id);
    if (!control) throw new Refusal("unknown_control", `The page declares no control ${JSON.stringify(id)}`);
    return control;
  }

  async #run(api: DevControlsPageApi, request: ControlsRequest): Promise<unknown> {
    if (request.controlId === undefined) throw new Refusal("invalid_input", "A run request names no control");
    const id = request.controlId;
    // Agent runs of one control take turns, and each checks the page is still the one the request was for right
    // before its handler is called: an earlier run may have navigated.
    // The wait is bounded: past HELLO_HOLD_MS the daemon has given up on this request, so it is refused rather than run
    // late, and a run that never ends cannot hold the control's later runs forever.
    const previous = this.#chains.get(id) ?? Promise.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = Promise.race([
      previous.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), HELLO_HOLD_MS);
      }),
    ]);
    const turn = ready.then((free) => {
      clearTimeout(timer);
      if (!free) throw new Refusal("control_busy", `An earlier agent run of ${JSON.stringify(id)} has not finished`);
      this.#checkRegistration(request);
      const control = this.#declared(api.list(), id);
      return { control, run: request.input === undefined ? api.run(id) : api.run(id, request.input) };
    });
    // The next run waits for this one's handler, or for the earlier run still going when this one was refused as busy.
    const settled = turn.then(({ run }) => run, () => previous).then(() => undefined, () => undefined);
    this.#chains.set(id, settled);
    void settled.then(() => {
      if (this.#chains.get(id) === settled) this.#chains.delete(id);
    });
    const { control, run: running } = await turn;
    const agent = request.agent ?? null;
    let run;
    try {
      run = await running;
    } catch (error) {
      // Refused by the registry before anything ran (wrong input, a control replaced meanwhile).
      this.#remember({ controlId: id, label: control.label, agent, ok: false, text: errorMessage(error), seq: null });
      throw error;
    }
    let state: unknown;
    try {
      state = api.list().find((candidate) => candidate.id === id)?.state;
    } catch {
      // The run happened; its answer goes without the state.
    }
    this.#agentSeqs.add(run.seq);
    if (this.#agentSeqs.size > AGENT_SEQ_LIMIT) this.#agentSeqs.delete(this.#agentSeqs.values().next().value!);
    // Runs can finish out of order (a replaced control's): only a later run takes the mark.
    if ((this.#marks.get(id)?.seq ?? 0) < run.seq) this.#marks.set(id, { seq: run.seq, agent });
    this.#remember({ controlId: id, label: control.label, agent, ok: run.ok, seq: run.seq, text: runStatus(run).text });
    return {
      ok: run.ok,
      ...(run.input === undefined ? {} : { input: bounded(run.input) }),
      ...(run.result === undefined ? {} : { result: bounded(run.result) }),
      ...(run.error === undefined ? {} : { error: run.error.slice(0, MAX_ERROR_LENGTH) }),
      ...(state === undefined ? {} : { state: bounded(state) }),
    };
  }

  #remember(run: Omit<AgentRun, "time">): void {
    const entry: AgentRun = { ...run, text: jsonText(run.text), time: new Date((this.#options.now ?? Date.now)()).toISOString() };
    this.#runs = [entry, ...this.#runs].slice(0, RECENT_AGENT_RUNS);
    this.#render();
    try {
      this.#options.onRun?.(entry);
    } catch {
      // Showing the run never changes the answer.
    }
  }

  #render(): void {
    this.element.hidden = this.#runs.length === 0;
    this.#list.replaceChildren(...this.#runs.map((run) => {
      const time = new Date(run.time);
      return h("li", { class: "dev-agent-run", "data-role": "agent-run", "data-control": run.controlId, "data-ok": String(run.ok) },
        h("span", { class: "dev-label" }, run.label),
        h("span", { class: "muted", "data-role": "agent-run-by" }, ` Run by ${agentLabel(run.agent)} `),
        h("time", { class: "muted", datetime: run.time }, time.toLocaleTimeString()),
        // The outcome is said in words, not only by color: a handler's error may read like a success.
        h("p", { class: "dev-status", "data-ok": String(run.ok) }, run.ok ? run.text : `Failed: ${run.text}`));
    }));
  }
}
