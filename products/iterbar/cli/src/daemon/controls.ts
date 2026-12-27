import { randomBytes } from "node:crypto";
import { appendFile, readFile, rename } from "node:fs/promises";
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
import { assertLinkedInside, assertNotLinked, CONTROL_RUNS_FILE, removeFile, temporaryPath, writeNewFile } from "../store/files.js";
import { readJson } from "./http.js";
import type { RouteContext } from "./routes.js";

/** How long a page gets to answer one control request. */
export const CONTROL_TIMEOUT_MS = 10_000;

/** Runs the run log keeps; older ones are dropped when it is compacted. */
export const MAX_CONTROL_RUNS = 200;

/** Runs an unfiltered `GET /feedback` lists next to the feedback. */
export const LISTED_CONTROL_RUNS = 20;

export { CONTROL_RUNS_FILE };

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
  /** The page's id for this registration, sent with every request so the page runs nothing meant for another. */
  readonly pageId: string;
  /** Increases with each page that says hello, so the newest page is the one with the largest. */
  readonly order: number;
}

interface Pending {
  /** The page registration the request went to; only it may answer, and a new hello on the socket ends it. */
  readonly page: ControlPage;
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
      const parsed = safeParse(() => safeParseMessage(pageMessageSchema, json, "page message"));
      if (!parsed?.success) return;
      const message = parsed.data;
      if (message.type === "controls.page") {
        // An agent's or tool's socket (no Origin) is never a page; a page names a URL on the origin it came from.
        if (origin === undefined || new URL(message.pageUrl).origin !== origin) return;
        // A page that navigated starts a new registration: requests made of the old one end, never run on the new URL.
        this.#endRequests(socket, "The page navigated before it answered");
        this.#order += 1;
        this.#pages.set(socket, { socket, pageUrl: message.pageUrl, pageId: message.pageId, order: this.#order });
        return;
      }
      const pending = this.#pending.get(message.requestId);
      // Only the current registration of the page the request went to may answer it.
      if (!pending || this.#pages.get(socket) !== pending.page) return;
      this.#settle(message.requestId);
      if (message.error) pending.reject(pageRefusal(message.error));
      else pending.resolve(message.result);
    });
    socket.once("close", () => {
      this.#pages.delete(socket);
      this.#endRequests(socket, "The page disconnected before it answered");
    });
  }

  /** Ends every request pending on `socket` with `no_page`. */
  #endRequests(socket: WebSocket, message: string): void {
    for (const [requestId, pending] of this.#pending) {
      if (pending.page.socket !== socket) continue;
      this.#settle(requestId);
      pending.reject(noPage(message));
    }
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
  request(page: ControlPage, request: Pick<ControlsRequest, "op" | "controlId" | "input" | "agent">): Promise<unknown> {
    // A page that disconnected or navigated since it was picked gets nothing more.
    if (this.#pages.get(page.socket) !== page || page.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(noPage("The page disconnected or navigated before the request was sent"));
    }
    this.#requests += 1;
    const requestId = `cq_${this.#requests}_${randomBytes(4).toString("hex")}`;
    const message: ControlsRequest = {
      schemaVersion: SCHEMA_VERSION, type: "controls.request", requestId, pageId: page.pageId, pageUrl: page.pageUrl, ...request,
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#settle(requestId);
        reject(controlError(504, "control_timeout", `The page did not answer the ${request.op} request within ${this.#timeoutMs / 1000} seconds`));
      }, this.#timeoutMs);
      this.#pending.set(requestId, { page, resolve, reject, timer });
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
  const parsed = safeParse(() => schema.safeParse(value));
  if (!parsed?.success) throw controlError(502, "internal", `The page sent a malformed ${label}`);
  return parsed.data;
}

/** Largest serialized `input`, `result` or `state` a stored run keeps; a larger one is replaced by {@link truncated}. */
export const MAX_STORED_VALUE_BYTES = 8 * 1024;

/** Longest error message a stored run keeps. */
const MAX_STORED_ERROR_LENGTH = 2000;

/** What a stored run keeps in place of a value larger than {@link MAX_STORED_VALUE_BYTES}. */
function truncated(value: unknown): unknown {
  if (value === undefined) return undefined;
  const bytes = Buffer.byteLength(JSON.stringify(value));
  return bytes <= MAX_STORED_VALUE_BYTES ? value : { "iterbar.truncated": true, bytes };
}

type NewControlRun = Omit<ControlRunEntry, "schemaVersion" | "id" | "kind" | "createdAt">;

/**
 * Runs a validation that may throw on input too deeply nested for the recursive schema (a `RangeError`); `undefined`
 * then, as for any other value that can't be validated.
 */
function safeParse<T>(validate: () => T): T | undefined {
  try {
    return validate();
  } catch {
    return undefined;
  }
}

/**
 * The stored control runs: one JSON line per run in `.iterbar/control-runs.jsonl` (mode 0600), appended in order, and
 * the newest {@link MAX_CONTROL_RUNS} kept in memory, so listings never read the file. Values are capped in size before
 * they are stored. A line cut short by a crash is skipped when read, and the next append starts on a new line. Past
 * twice {@link MAX_CONTROL_RUNS} lines the file is rewritten with the newest. A write that fails is reported, never
 * turned into a failed run: the run already happened in the page.
 */
export class ControlRunLog {
  readonly #file: string;
  readonly #projectRoot: string | undefined;
  readonly #tmpDirectory: string;
  readonly #now: () => number;
  readonly #onError: (error: unknown) => void;
  #tail: Promise<unknown> = Promise.resolve();
  #loaded: Promise<void> | undefined;
  #runs: ControlRunEntry[] = [];
  /** The newest runs already in the file, in file order: what a compaction rewrites. */
  #written: ControlRunEntry[] = [];
  #lines = 0;
  #needsNewline = false;
  #closed = false;
  #ids = 0;

  readonly #assertHeld: () => Promise<void>;

  /**
   * `assertHeld` throws once this process no longer owns the store (another daemon took it over): no write is made
   * after that, so a run log another daemon now owns is never appended to or replaced.
   */
  constructor(directory: string, tmpDirectory: string, options: {
    projectRoot?: string;
    now?: () => number;
    onError?: (error: unknown) => void;
    assertHeld?: () => Promise<void>;
  } = {}) {
    this.#assertHeld = options.assertHeld ?? (() => Promise.resolve());
    this.#file = join(directory, CONTROL_RUNS_FILE);
    this.#projectRoot = options.projectRoot;
    this.#tmpDirectory = tmpDirectory;
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError ?? (() => undefined);
  }

  async #assertLogPath(): Promise<void> {
    if (this.#projectRoot === undefined) await assertNotLinked(this.#file);
    else await assertLinkedInside(this.#projectRoot, this.#file, { allowMissingTarget: true });
  }

  /** Reads the file once; one that can't be read is reported and the log starts empty. */
  #load(): Promise<void> {
    this.#loaded ??= (async () => {
      let text: string;
      try {
        await this.#assertLogPath();
        text = await readFile(this.#file, "utf8");
      } catch (error) {
        if (errnoCode(error) !== "ENOENT") this.#onError(error);
        return;
      }
      this.#needsNewline = text.length > 0 && !text.endsWith("\n");
      const lines = text.split("\n").filter((line) => line.length > 0);
      this.#lines = lines.length;
      for (const line of lines) {
        let json: unknown;
        try {
          json = JSON.parse(line);
        } catch {
          continue;
        }
        const parsed = safeParse(() => safeParseMessage(controlRunEntrySchema, json, "control run"));
        if (parsed?.success) this.#runs.push(parsed.data);
      }
      this.#runs = this.#runs.slice(-MAX_CONTROL_RUNS);
      this.#written = [...this.#runs];
    })();
    return this.#loaded;
  }

  /** Stores a run, giving it its id and time; resolves with the entry even when writing it failed. */
  async append(run: NewControlRun): Promise<ControlRunEntry> {
    await this.#load();
    const now = this.#now();
    this.#ids += 1;
    const entry = parseMessage(controlRunEntrySchema, {
      schemaVersion: SCHEMA_VERSION,
      id: `cr_${now.toString(36)}_${this.#ids.toString(36)}_${randomBytes(3).toString("hex")}`,
      kind: "control_run",
      pageUrl: run.pageUrl,
      controlId: run.controlId,
      ...(run.input === undefined ? {} : { input: truncated(run.input) }),
      ok: run.ok,
      ...(run.result === undefined ? {} : { result: truncated(run.result) }),
      ...(run.error === undefined ? {} : { error: run.error.slice(0, MAX_STORED_ERROR_LENGTH) }),
      ...(run.state === undefined ? {} : { state: truncated(run.state) }),
      agent: run.agent,
      createdAt: new Date(now).toISOString(),
    }, "control run");
    this.#runs.push(entry);
    if (this.#runs.length > MAX_CONTROL_RUNS) this.#runs.shift();
    const write = this.#tail.then(() => this.#write(entry));
    this.#tail = write.catch((error: unknown) => this.#onError(error));
    await this.#tail;
    return entry;
  }

  async #write(entry: ControlRunEntry): Promise<void> {
    if (this.#closed) return;
    await this.#assertHeld();
    await this.#assertLogPath();
    const separator = this.#needsNewline ? "\n" : "";
    // A failed append may leave part of a line behind; the next one then starts on a new line.
    this.#needsNewline = true;
    await appendFile(this.#file, `${separator}${JSON.stringify(entry)}\n`, { mode: 0o600 });
    this.#needsNewline = false;
    this.#lines += 1;
    this.#written.push(entry);
    if (this.#written.length > MAX_CONTROL_RUNS) this.#written.shift();
    if (this.#lines <= 2 * MAX_CONTROL_RUNS) return;
    // Rewritten from the runs already written (one still queued is appended after); a failed rewrite is tried again
    // after as many runs again.
    this.#lines = this.#written.length;
    const temporary = temporaryPath(this.#tmpDirectory, "control-runs");
    await writeNewFile(temporary, this.#written.map((kept) => `${JSON.stringify(kept)}\n`).join(""), 0o600);
    try {
      await this.#assertHeld();
      await rename(temporary, this.#file);
    } catch (error) {
      await removeFile(temporary);
      throw error;
    }
  }

  /** The newest `limit` runs (all kept ones by default), oldest first. */
  async list(limit = MAX_CONTROL_RUNS): Promise<ControlRunEntry[]> {
    await this.#load();
    return this.#runs.slice(-limit);
  }

  /** Waits for pending writes and stops writing; called before the store lock is released. */
  async close(): Promise<void> {
    await this.#tail;
    this.#closed = true;
    await this.#tail;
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
        agent: request.agent,
      });
    } catch (error) {
      // A run the page may still have made (it timed out or the page went away mid-run) is recorded as not confirmed.
      if (error instanceof DaemonHttpError && (error.code === "control_timeout" || error.code === "no_page")) {
        await context.controlRuns.append({ ...base, ok: false, error: `${error.code}: ${error.message}` });
      }
      throw error;
    }
    const parsed = safeParse(() => pageControlRunSchema.safeParse(answer));
    if (!parsed?.success) {
      // The handler may have run: the run is recorded as not confirmed.
      await context.controlRuns.append({ ...base, ok: false, error: "internal: the page sent a malformed run answer" });
      throw controlError(502, "internal", "The page sent a malformed control run");
    }
    const run = parsed.data;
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
