import { SCHEMA_VERSION, type ControlsRequest, type PageMessage } from "@iterbar/core";
import { h } from "../dom.js";
import { readControlsApi, type DevControlsPageApi, type DevControlView } from "./dev-sheet.js";

/** Agent runs the Dev sheet lists, newest first. */
export const RECENT_AGENT_RUNS = 10;

/** Longest error message an answer carries, as the daemon's schema allows. */
const MAX_ERROR_LENGTH = 2000;

/** Longest result or error text a listed run shows. */
const MAX_TEXT_LENGTH = 200;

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

function shortText(value: unknown): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH - 1)}…` : text;
}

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
    state: control.state === undefined ? null : control.state,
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
  #registration: { readonly pageId: string; readonly pageUrl: string } | null = null;
  #runs: AgentRun[] = [];
  /** The latest agent run of each control that reached its handler, by control id. */
  readonly #marks = new Map<string, { readonly seq: number; readonly agent: string | null }>();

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
    this.#registration = null;
    this.announce();
  }

  /** The connection closed or changed: requests made on it are no longer this page's to answer. */
  disconnected(): void {
    this.#registration = null;
  }

  /**
   * Tells the daemon this page has controls, unless it already knows this page at its current URL. Called when the
   * connection opens, when the page's controls appear and when the page navigates.
   */
  announce(): void {
    const pageUrl = this.#options.pageUrl();
    if (pageUrl === null || pageUrl === this.#registration?.pageUrl || !this.#api()) return;
    const pageId = newPageId();
    if (this.#options.send({ schemaVersion: SCHEMA_VERSION, type: "controls.page", pageUrl, pageId })) {
      this.#registration = { pageId, pageUrl };
    }
  }

  /** The text marking a control the agent ran: when its latest run (action log entry `seq`) was an agent's. */
  mark(controlId: string, seq: number): string | null {
    const mark = this.#marks.get(controlId);
    return mark && mark.seq === seq ? `Run by ${agentLabel(mark.agent)}` : null;
  }

  /** Answers one request from the daemon. */
  async handle(request: ControlsRequest): Promise<void> {
    const answer = await this.#answer(request);
    this.#options.send({ schemaVersion: SCHEMA_VERSION, type: "controls.response", requestId: request.requestId, ...answer });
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
      const registration = this.#registration;
      // A request made before the page navigated (or reconnected) names a registration it no longer has.
      if (!registration || request.pageId !== registration.pageId || request.pageUrl !== registration.pageUrl
        || this.#options.pageUrl() !== registration.pageUrl) {
        throw new Refusal("page_changed", "The page navigated or reloaded since the request was made");
      }
      const api = this.#api();
      if (!api) throw new Refusal("no_controls", "The page has no dev controls");
      switch (request.op) {
        case "list":
          return { result: { controls: api.list().map(controlInfo), groups: [...api.groups()], presets: api.presets().map(({ id, label }) => ({ id, label })) } };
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
    const control = this.#declared(api.list(), id);
    const agent = request.agent ?? null;
    let run;
    try {
      run = request.input === undefined ? await api.run(id) : await api.run(id, request.input);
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
    this.#marks.set(id, { seq: run.seq, agent });
    this.#remember({
      controlId: id, label: control.label, agent, ok: run.ok, seq: run.seq,
      text: run.ok ? (run.result === undefined || run.result === null ? "Done." : `Done: ${shortText(run.result)}`) : run.error || "The control failed.",
    });
    return {
      ok: run.ok,
      ...(run.input === undefined ? {} : { input: run.input }),
      ...(run.result === undefined ? {} : { result: run.result }),
      ...(run.error === undefined ? {} : { error: run.error.slice(0, MAX_ERROR_LENGTH) }),
      ...(state === undefined ? {} : { state }),
    };
  }

  #remember(run: Omit<AgentRun, "time">): void {
    const entry: AgentRun = { ...run, text: shortText(run.text), time: new Date((this.#options.now ?? Date.now)()).toISOString() };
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
        h("p", { class: "dev-status", "data-ok": String(run.ok) }, run.text));
    }));
  }
}
