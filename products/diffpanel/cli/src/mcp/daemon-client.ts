/// <reference lib="es2024.string" />
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { assertDiffpanelStorageOwner } from "@diffpanel/storage";
import { DiffpanelToolError } from "./errors.js";

const REQUEST_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 15_000;
const POLL_MS = 50;
const DAEMON_HOST = "127.0.0.1";
// Where a request certainly never reached the daemon. Other failures may follow a commit, so a write is not resent.
const NEVER_SENT = new Set(["ECONNREFUSED"]);
const LOST = new Set(["ECONNRESET", "EPIPE", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CLOSED"]);
const RESPAWN_MS = 250;
const UNKNOWN_OUTCOME = " It is unknown whether the change was made: read the review before trying again.";
// The daemon refuses longer encoded review IDs.
const MAX_ENCODED_REVIEW_ID = 8 * 1024;

export interface DaemonCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface DaemonClientOptions {
  /** The Diffpanel home whose daemon.json names the daemon. */
  readonly home: string;
  /** Starts the daemon when none answers. Defaults to `diffpanel serve` through the running CLI. */
  readonly daemonCommand?: DaemonCommand;
  readonly startTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

interface Discovery {
  readonly host: string;
  readonly port: number;
  readonly token: string;
}

/** An event of a review, as the daemon streams it. */
export interface DaemonEvent {
  readonly sequence: number;
  readonly kind: string;
  readonly [key: string]: unknown;
}

export interface DaemonResponse {
  readonly status: number;
  readonly body: unknown;
}

function causeCode(error: unknown): string | undefined {
  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === "string") return code;
    current = cause;
  }
  return undefined;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Review IDs travel in one path segment; the daemon spells the dot segments with a leading colon. */
export function apiReviewId(id: string): string {
  if (!id.isWellFormed() || encodeURIComponent(id).length > MAX_ENCODED_REVIEW_ID) {
    throw new DiffpanelToolError("invalid_request", "reviewId must be well-formed text that fits in a URL.", {
      issues: [{ path: "$.reviewId", rule: "Expected well-formed text of at most 8 KiB encoded" }],
    });
  }
  return id === "." || id === ".." ? `:${id}` : encodeURIComponent(id);
}

/** A client of the review daemon. It reads daemon.json for every request and starts the daemon when none answers. */
export class DaemonClient {
  readonly #home: string;
  readonly #command: DaemonCommand;
  readonly #startTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  #starting: Promise<Discovery> | undefined;

  constructor(options: DaemonClientOptions) {
    this.#home = options.home;
    this.#command = options.daemonCommand ?? { command: process.execPath, args: [...process.execArgv, process.argv[1] ?? "", "serve"] };
    this.#startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  #checkedHome(home: string): string {
    try {
      return assertDiffpanelStorageOwner(home);
    } catch (error) {
      throw new DiffpanelToolError("daemon_unavailable", error instanceof Error ? error.message : String(error), {}, { cause: error });
    }
  }

  async #discover(home = this.#home): Promise<Discovery | null> {
    const checkedHome = this.#checkedHome(home);
    let info: Partial<Discovery> | null;
    try {
      info = JSON.parse(await readFile(join(checkedHome, "daemon.json"), "utf8")) as Partial<Discovery> | null;
    } catch {
      // Missing, half-written or unreadable: no daemon yet. The contents are never quoted, since they hold the token.
      return null;
    }
    if (info?.host !== DAEMON_HOST || !Number.isInteger(info.port) || info.port! < 1 || info.port! > 65535 ||
        typeof info.token !== "string" || !/^[a-f0-9]{64}$/.test(info.token)) return null;
    // daemon.json survives a crash; a recorded process that is gone leaves nothing to ask.
    const { pid, lockOwnerToken } = info as { pid?: unknown; lockOwnerToken?: unknown };
    if (typeof pid === "number" && !processExists(pid)) return null;
    // The lifetime lock names the daemon that owns the file; a mismatch is a record another process outlived.
    if (typeof lockOwnerToken === "string") {
      try {
        const owner = JSON.parse(await readFile(join(checkedHome, "daemon.lock", "owner.json"), "utf8")) as { token?: unknown } | null;
        if (owner?.token !== lockOwnerToken) return null;
      } catch {
        return null;
      }
    }
    return { host: info.host, port: info.port!, token: info.token };
  }

  /**
   * The daemon's answer, or undefined when nothing that is the daemon answers at that address (a stale file): no
   * listener, a refused token, or a reply that is not the daemon's JSON. 503 `starting` is the daemon's, and is returned.
   */
  async #send(info: Discovery, method: string, path: string, json: unknown, timeoutMs = this.#requestTimeoutMs): Promise<DaemonResponse | undefined> {
    try {
      const response = await fetch(`http://${info.host}:${info.port}${path}`, {
        method,
        headers: { authorization: `Bearer ${info.token}`, ...(json === undefined ? {} : { "content-type": "application/json" }) },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "manual",
      });
      // The daemon never redirects.
      if (response.status === 401 || response.status >= 300 && response.status < 400) return undefined;
      const text = await response.text();
      let body: unknown = null;
      try {
        body = text === "" ? null : JSON.parse(text);
      } catch {
        return this.#notDaemon(method);
      }
      if (response.status >= 400 && typeof (body as { error?: { code?: unknown } } | null)?.error?.code !== "string") return this.#notDaemon(method);
      return { status: response.status, body };
    } catch (error) {
      const code = causeCode(error);
      // Not HTTP at all: something other than the daemon listens there.
      if (code !== undefined && (NEVER_SENT.has(code) || code.startsWith("HPE_"))) return undefined;
      if (code !== undefined && LOST.has(code)) return this.#notDaemon(method, error);
      if ((error as Error | undefined)?.name === "TimeoutError") {
        throw new DiffpanelToolError("daemon_unavailable",
          `The Diffpanel daemon did not answer within ${timeoutMs} ms.${method === "GET" ? "" : UNKNOWN_OUTCOME}`, {}, { cause: error });
      }
      throw error;
    }
  }

  /** A reply that is not the daemon's, or a lost connection: a read can start over, a write may already have happened. */
  #notDaemon(method: string, cause?: unknown): undefined {
    if (method === "GET") return undefined;
    throw new DiffpanelToolError("daemon_unavailable", `The Diffpanel daemon's answer was lost or unusable.${UNKNOWN_OUTCOME}`, {}, { cause });
  }

  #start(): Promise<Discovery> {
    this.#starting ??= this.#spawnAndWait().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #spawnAndWait(): Promise<Discovery> {
    const { command, args } = this.#command;
    let spawnError: Error | undefined;
    let running: ChildProcess | undefined;
    const launch = (home: string) => {
      const checkedHome = this.#checkedHome(home);
      const child = spawn(command, [...args], {
        detached: true, stdio: "ignore", env: { ...process.env, DIFFPANEL_HOME: checkedHome },
      });
      child.once("error", (error) => { spawnError = error; });
      child.once("exit", () => { if (running === child) running = undefined; });
      child.unref();
      running = child;
      return checkedHome;
    };
    const home = launch(this.#home);
    const deadline = Date.now() + this.#startTimeoutMs;
    let ready = false;
    try {
      while (Date.now() < deadline && !spawnError) {
        const info = await this.#discover(home);
        const response = info && await this.#send(info, "GET", "/api/reviews?state=open", undefined, Math.max(1, Math.min(2_000, deadline - Date.now())))
          .catch(() => undefined);
        if (info && response && response.status < 400) {
          ready = true;
          return info;
        }
        // A serve that lost the lifetime lock to a daemon that is still stopping exits; try again until the deadline.
        if (!running && !response) {
          await sleep(RESPAWN_MS);
          launch(home);
        }
        await sleep(POLL_MS);
      }
    } finally {
      // Do not leave a daemon that never became ready behind.
      if (!ready) running?.kill();
    }
    throw new DiffpanelToolError("daemon_unavailable",
      `No Diffpanel daemon answered and \`diffpanel serve\` did not publish one${spawnError ? ` (${spawnError.message})` : ` within ${this.#startTimeoutMs} ms`}. Run \`diffpanel serve\` and call the tool again.`,
      {}, { cause: spawnError });
  }

  /**
   * The review's event stream from `after` on, until `signal` aborts. It reconnects when the stream ends or the daemon
   * goes away (starting one when none answers, as `request` does) and resumes after the last event it yielded, so none is
   * lost or repeated. A daemon that cannot start, and an answer that retrying will not change, end it with an error.
   */
  async *events(path: string, after: number, signal: AbortSignal): AsyncGenerator<DaemonEvent> {
    let cursor = after;
    let stale = false;
    const aborted = new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    while (!signal.aborted) {
      try {
        // A record that no longer answers (refused, wrong token, not the daemon) is replaced by a started daemon.
        const info = stale ? await Promise.race([this.#start(), aborted]) : await this.#discover() ?? await Promise.race([this.#start(), aborted]);
        if (!info) return;
        stale = true;
        const response = await fetch(`http://${info.host}:${info.port}${path}/events?cursor=${cursor}`, {
          headers: { authorization: `Bearer ${info.token}` }, signal, redirect: "manual",
        });
        const refusal = response.status === 200 ? null : await response.text().then((text) => {
          try {
            return (JSON.parse(text) as { error?: { code?: unknown; message?: unknown } } | null)?.error ?? null;
          } catch {
            return null;
          }
        }, () => null);
        // A 200 that is not an event stream is another server on a stale port; so is a 401, a redirect or a reply without the daemon's error.
        const notDaemon = response.status === 200 ? !(response.headers.get("content-type") ?? "").startsWith("text/event-stream")
          : response.status === 401 || response.status >= 300 && response.status < 400 || typeof refusal?.code !== "string";
        if (notDaemon) {
          await response.body?.cancel().catch(() => undefined);
          await sleep(RESPAWN_MS, undefined, { signal });
          continue;
        }
        if (response.status === 404) throw new DiffpanelToolError("review_not_found", "The review no longer exists.");
        // 503: a daemon that is starting or stopping; the next connection finds the new one.
        if (response.status >= 400 && response.status !== 503) {
          throw new DiffpanelToolError(refusal!.code as string, typeof refusal!.message === "string" ? refusal!.message : `The daemon answered HTTP ${response.status}.`, { status: response.status });
        }
        if (response.status === 200 && response.body) {
          stale = false;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
                const block = buffer.slice(0, end);
                buffer = buffer.slice(end + 2);
                const data = block.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
                if (data === "") continue;
                const event = JSON.parse(data) as DaemonEvent;
                cursor = event.sequence;
                yield event;
              }
            }
          } finally {
            await reader.cancel().catch(() => undefined);
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        // Only a lost or refused connection is retried; the daemon's own errors and a failed start are the caller's.
        if (error instanceof DiffpanelToolError || !(error instanceof TypeError || causeCode(error) !== undefined)) throw error;
        stale = true;
      }
      if (!signal.aborted) await sleep(RESPAWN_MS, undefined, { signal }).catch(() => undefined);
    }
  }

  /** One request. A response with an error status becomes a tool error carrying the daemon's `error.code`. */
  async request(method: string, path: string, json?: unknown): Promise<unknown> {
    const deadline = Date.now() + this.#startTimeoutMs;
    for (;;) {
      const current = await this.#discover();
      let response = current ? await this.#send(current, method, path, json) : undefined;
      if (!response) {
        response = await this.#send(await this.#start(), method, path, json);
        if (!response) throw new DiffpanelToolError("daemon_unavailable", "The Diffpanel daemon stopped answering. Run `diffpanel serve` and call the tool again.");
      }
      const errorBody = (response.body as { error?: { code?: unknown; message?: unknown; paths?: unknown } } | null)?.error;
      const { code, message, paths } = errorBody ?? {};
      // A daemon that is opening its store has not seen the request; wait for it.
      if (response.status === 503 && code === "starting" && Date.now() < deadline) {
        await sleep(POLL_MS);
        continue;
      }
      if (response.status >= 400) {
        const details: Record<string, unknown> = { status: response.status };
        if (Array.isArray(paths) && paths.every((entry) => typeof entry === "string")) details.paths = paths;
        throw new DiffpanelToolError(code as string, typeof message === "string" ? message : `The daemon answered HTTP ${response.status}.`, details);
      }
      return response.body;
    }
  }
}
