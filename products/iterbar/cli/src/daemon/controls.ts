import { randomBytes } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { DaemonHttpError, invalidRequest, sendJson } from "@devroll/local-daemon";
import {
  controlRunEntrySchema,
  controlRunRequestSchema,
  controlsListSchema,
  controlsQuerySchema,
  controlStatesSchema,
  pageControlRunSchema,
  pageMessageSchema,
  parseMessage,
  safeParseMessage,
  SCHEMA_VERSION,
  type ControlRunEntry,
  type ControlRunListResponse,
  type ControlRunResponse,
  type ControlsList,
  type ControlsListResponse,
  type ControlsRequest,
  type ControlStateResponse,
  type DaemonErrorCode,
} from "@iterbar/core";
import { WebSocket } from "ws";
import type { z } from "zod";
import { errnoCode } from "../store/errors.js";
import { writeFileAtomic } from "../store/files.js";
import { readJson } from "./http.js";
import type { RouteContext } from "./routes.js";

/** How long a page gets to answer one control request. */
export const CONTROL_TIMEOUT_MS = 10_000;

/** Runs the run log keeps; older ones are dropped when it is compacted. */
export const MAX_CONTROL_RUNS = 1000;

/** Runs an unfiltered `GET /feedback` lists next to the feedback. */
export const LISTED_CONTROL_RUNS = 100;

/** The run log's file in `.iterbar/`. */
export const CONTROL_RUNS_FILE = "control-runs.jsonl";

function controlError(status: number, code: DaemonErrorCode, message: string): DaemonHttpError<DaemonErrorCode> {
  return new DaemonHttpError<DaemonErrorCode>(status, code, message);
}

const noPage = (message: string) => controlError(409, "no_page", message);
const unknownControl = (id: string) => controlError(404, "unknown_control", `The page declares no control ${JSON.stringify(id)}`);
const invalidInput = (message: string) => controlError(400, "invalid_input", message);

/** The daemon's error for a page's refusal; the registry's own codes are mapped onto the daemon's. */
function pageRefusal(error: { readonly code: string; readonly message: string }): DaemonHttpError<DaemonErrorCode> {
  switch (error.code) {
    case "unknown_control":
      return controlError(404, "unknown_control", error.message);
    case "invalid_input":
    case "invalid_option":
    case "not_runnable":
      return invalidInput(error.message);
    default:
      return controlError(502, "internal", `The page refused the request (${error.code}): ${error.message}`);
  }
}

interface ControlPage {
  readonly socket: WebSocket;
  readonly pageUrl: string;
  /** Increases with each page that says hello, so the newest page is the one with the largest. */
  readonly order: number;
}

interface Pending {
  readonly socket: WebSocket;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: NodeJS.Timeout;
}

export interface ControlPagesOptions {
  /** How long a page gets to answer; defaults to {@link CONTROL_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
}

/**
 * The dev pages connected on `/events` that hold controls, and the requests relayed to them. Only a browser socket
 * counts: its upgrade carried an `Origin` the daemon allowed (the origin of a dev server registered with
 * `POST /origins`), and the page it names must be on that origin.
 */
export class ControlPages {
  readonly #pages = new Map<WebSocket, ControlPage>();
  readonly #pending = new Map<string, Pending>();
  readonly #timeoutMs: number;
  #order = 0;
  #requests = 0;

  constructor(options: ControlPagesOptions = {}) {
    this.#timeoutMs = options.timeoutMs ?? CONTROL_TIMEOUT_MS;
  }

  /** Starts listening to an accepted `/events` client for the messages a dev page sends. */
  attach(socket: WebSocket, request: IncomingMessage): void {
    const origin = request.headers.origin;
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      let json: unknown;
      try {
        json = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.concat(data as Buffer[]).toString("utf8"));
      } catch {
        return;
      }
      const parsed = safeParseMessage(pageMessageSchema, json, "page message");
      if (!parsed.success) return;
      const message = parsed.data;
      if (message.type === "controls.page") {
        // An agent's or tool's socket (no Origin) is never a page; a page names a URL on the origin it came from.
        if (origin === undefined || new URL(message.pageUrl).origin !== origin) return;
        this.#order += 1;
        this.#pages.set(socket, { socket, pageUrl: message.pageUrl, order: this.#order });
        return;
      }
      const pending = this.#pending.get(message.requestId);
      // Only the socket the request went to may answer it.
      if (!pending || pending.socket !== socket) return;
      this.#settle(message.requestId);
      if (message.error) pending.reject(pageRefusal(message.error));
      else pending.resolve(message.result);
    });
    socket.once("close", () => {
      this.#pages.delete(socket);
      for (const [requestId, pending] of this.#pending) {
        if (pending.socket !== socket) continue;
        this.#settle(requestId);
        pending.reject(noPage("The page disconnected before it answered"));
      }
    });
  }

  #settle(requestId: string): void {
    const pending = this.#pending.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(requestId);
  }

  /** The newest connected page, or the newest at `pageUrl`; `no_page` when there is none. */
  page(pageUrl?: string): ControlPage {
    let newest: ControlPage | undefined;
    for (const page of this.#pages.values()) {
      if (page.socket.readyState !== WebSocket.OPEN) continue;
      if (pageUrl !== undefined && page.pageUrl !== pageUrl) continue;
      if (!newest || page.order > newest.order) newest = page;
    }
    if (!newest) {
      throw noPage(pageUrl === undefined
        ? "No dev page with controls is connected; open the app in the browser with the dev server running"
        : `No dev page with controls is connected at ${pageUrl}`);
    }
    return newest;
  }

  /** Sends one request to `page` and resolves with its result; `control_timeout` when it does not answer in time. */
  request(page: ControlPage, request: Pick<ControlsRequest, "op" | "controlId" | "input">): Promise<unknown> {
    this.#requests += 1;
    const requestId = `cq_${this.#requests}_${randomBytes(4).toString("hex")}`;
    const message: ControlsRequest = { schemaVersion: SCHEMA_VERSION, type: "controls.request", requestId, ...request };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#settle(requestId);
        reject(controlError(504, "control_timeout", `The page did not answer the ${request.op} request within ${this.#timeoutMs / 1000} seconds`));
      }, this.#timeoutMs);
      this.#pending.set(requestId, { socket: page.socket, resolve, reject, timer });
      page.socket.send(JSON.stringify(message), (error) => {
        if (!error) return;
        this.#settle(requestId);
        reject(noPage("The page disconnected before the request reached it"));
      });
    });
  }

  /** The page's controls, groups and presets. */
  async list(page: ControlPage): Promise<ControlsList> {
    return parsePage(controlsListSchema, await this.request(page, { op: "list" }), "control list");
  }

  /** Ends every pending request; the daemon is shutting down. */
  close(): void {
    for (const [requestId, pending] of this.#pending) {
      this.#settle(requestId);
      pending.reject(noPage("The daemon is shutting down"));
    }
    this.#pages.clear();
  }
}

/** A page's answer checked against its schema; a malformed one is the page's fault, reported as `internal`. */
function parsePage<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw controlError(502, "internal", `The page sent a malformed ${label}`);
  return parsed.data;
}

/**
 * The stored control runs: one JSON line per run in `.iterbar/control-runs.jsonl`, appended in order. A line cut short
 * by a crash is skipped when read. Past twice {@link MAX_CONTROL_RUNS} lines the file is rewritten with the newest.
 */
export class ControlRunLog {
  readonly #file: string;
  readonly #tmpDirectory: string;
  readonly #now: () => number;
  #tail: Promise<unknown> = Promise.resolve();
  #lines: number | undefined;
  #ids = 0;

  constructor(directory: string, tmpDirectory: string, now: () => number = Date.now) {
    this.#file = join(directory, CONTROL_RUNS_FILE);
    this.#tmpDirectory = tmpDirectory;
    this.#now = now;
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  async #read(): Promise<{ runs: ControlRunEntry[]; lines: number }> {
    let text: string;
    try {
      text = await readFile(this.#file, "utf8");
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return { runs: [], lines: 0 };
      throw error;
    }
    const lines = text.split("\n").filter((line) => line.length > 0);
    const runs: ControlRunEntry[] = [];
    for (const line of lines) {
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        continue;
      }
      const parsed = safeParseMessage(controlRunEntrySchema, json, "control run");
      if (parsed.success) runs.push(parsed.data);
    }
    return { runs, lines: lines.length };
  }

  /** Stores a run, giving it its id and time. */
  append(run: Omit<ControlRunEntry, "schemaVersion" | "id" | "kind" | "createdAt">): Promise<ControlRunEntry> {
    return this.#serial(async () => {
      const now = this.#now();
      this.#ids += 1;
      const entry = parseMessage(controlRunEntrySchema, {
        schemaVersion: SCHEMA_VERSION,
        id: `cr_${now.toString(36)}_${this.#ids.toString(36)}_${randomBytes(3).toString("hex")}`,
        kind: "control_run",
        ...run,
        createdAt: new Date(now).toISOString(),
      }, "control run");
      this.#lines ??= (await this.#read()).lines;
      await appendFile(this.#file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      this.#lines += 1;
      if (this.#lines > 2 * MAX_CONTROL_RUNS) {
        const keep = (await this.#read()).runs.slice(-MAX_CONTROL_RUNS);
        await writeFileAtomic(this.#tmpDirectory, this.#file, keep.map((kept) => `${JSON.stringify(kept)}\n`).join(""));
        this.#lines = keep.length;
      }
      return entry;
    });
  }

  /** The newest `limit` runs (all kept ones by default), oldest first. */
  list(limit = MAX_CONTROL_RUNS): Promise<ControlRunEntry[]> {
    return this.#serial(async () => (await this.#read()).runs.slice(-limit));
  }
}

/** The `GET /controls` and `GET /controls/state` query; a parameter given more than once is refused. */
function controlsQuery(url: URL) {
  const query: Record<string, string> = {};
  for (const name of ["pageUrl", "controlId"] as const) {
    const values = url.searchParams.getAll(name);
    if (values.length > 1) throw invalidRequest(`The ${name} parameter was given more than once`);
    if (values[0] !== undefined) query[name] = values[0];
  }
  return parseMessage(controlsQuerySchema, query, "controls query");
}

/** Refuses a run the control cannot take, before anything reaches the page. */
function checkRunInput(control: ControlsList["controls"][number], input: unknown): void {
  switch (control.kind) {
    case "value":
      throw invalidInput(`The control ${JSON.stringify(control.id)} is a read-only value and cannot run`);
    case "select":
      if (typeof input !== "string" || !control.options?.some((option) => option.id === input)) {
        const options = (control.options ?? []).map((option) => option.id).join(", ");
        throw invalidInput(`The control ${JSON.stringify(control.id)} has no option ${JSON.stringify(input ?? null)}; its options are ${options}`);
      }
      return;
    case "toggle":
      if (input !== undefined && typeof input !== "boolean") {
        throw invalidInput(`The control ${JSON.stringify(control.id)} takes true, false or no input`);
      }
      return;
    default:
      return;
  }
}

/** Route handlers for the controls endpoints. */
export const controlHandlers = {
  async listControls(context: RouteContext): Promise<void> {
    const { pageUrl } = controlsQuery(context.url);
    const page = context.controls.page(pageUrl);
    const list = await context.controls.list(page);
    const body: ControlsListResponse = { schemaVersion: SCHEMA_VERSION, pageUrl: page.pageUrl, ...list };
    sendJson(context.response, 200, body, context.headers);
  },

  /**
   * Runs only a control the page declared, with input it accepts: the page's own list is read first, so a run is
   * refused here (`unknown_control`, `invalid_input`) without reaching a handler. The run is stored either way it ends
   * at the page, with the agent's name.
   */
  async runControl(context: RouteContext): Promise<void> {
    const request = await readJson(context.request, controlRunRequestSchema, "control run request");
    const page = context.controls.page(request.pageUrl);
    const { controls } = await context.controls.list(page);
    const control = controls.find((candidate) => candidate.id === request.controlId);
    if (!control) throw unknownControl(request.controlId);
    checkRunInput(control, request.input);
    const base = {
      pageUrl: page.pageUrl,
      controlId: request.controlId,
      ...(request.input === undefined ? {} : { input: request.input }),
      agent: request.agent,
    };
    let answer: unknown;
    try {
      answer = await context.controls.request(page, {
        op: "run", controlId: request.controlId, ...(request.input === undefined ? {} : { input: request.input }),
      });
    } catch (error) {
      // A run the page may still have made (it timed out or the page went away mid-run) is recorded as not confirmed.
      if (error instanceof DaemonHttpError && (error.code === "control_timeout" || error.code === "no_page")) {
        await context.controlRuns.append({ ...base, ok: false, error: `${error.code}: ${error.message}` });
      }
      throw error;
    }
    const run = parsePage(pageControlRunSchema, answer, "control run");
    const entry = await context.controlRuns.append({
      ...base,
      ...(run.input === undefined ? {} : { input: run.input }),
      ok: run.ok,
      ...(run.result === undefined ? {} : { result: run.result }),
      ...(run.error === undefined ? {} : { error: run.error }),
      ...(run.state === undefined ? {} : { state: run.state }),
    });
    const body: ControlRunResponse = { schemaVersion: SCHEMA_VERSION, run: entry };
    sendJson(context.response, 200, body, context.headers);
  },

  async listControlRuns(context: RouteContext): Promise<void> {
    const body: ControlRunListResponse = { schemaVersion: SCHEMA_VERSION, runs: await context.controlRuns.list() };
    sendJson(context.response, 200, body, context.headers);
  },

  async getControlState(context: RouteContext): Promise<void> {
    const { pageUrl, controlId } = controlsQuery(context.url);
    const page = context.controls.page(pageUrl);
    if (controlId !== undefined) {
      const { controls } = await context.controls.list(page);
      if (!controls.some((control) => control.id === controlId)) throw unknownControl(controlId);
    }
    const answer = await context.controls.request(page, { op: "state", ...(controlId === undefined ? {} : { controlId }) });
    const { states } = parsePage(controlStatesSchema, answer, "control state");
    const body: ControlStateResponse = {
      schemaVersion: SCHEMA_VERSION,
      pageUrl: page.pageUrl,
      states: controlId === undefined ? states : states.filter((state) => state.id === controlId),
    };
    sendJson(context.response, 200, body, context.headers);
  },
};
