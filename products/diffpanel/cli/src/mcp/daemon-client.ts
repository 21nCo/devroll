/// <reference lib="es2024.string" />
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DiffpanelToolError } from "./errors.js";

const REQUEST_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 15_000;
const POLL_MS = 50;
const DAEMON_HOST = "127.0.0.1";
// Where a request certainly never reached the daemon. Other failures may follow a commit, so a write is not resent.
const NEVER_SENT = new Set(["ECONNREFUSED"]);
const LOST = new Set(["ECONNRESET", "EPIPE", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CLOSED"]);
const RESPAWN_MS = 250;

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
  if (!id.isWellFormed()) {
    throw new DiffpanelToolError("invalid_request", "reviewId must be well-formed text.", {
      issues: [{ path: "$.reviewId", rule: "Expected well-formed text" }],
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

  async #discover(): Promise<Discovery | null> {
    let info: Partial<Discovery> | null;
    try {
      info = JSON.parse(await readFile(join(this.#home, "daemon.json"), "utf8")) as Partial<Discovery> | null;
    } catch {
      // Missing, half-written or unreadable: no daemon yet. The contents are never quoted, since they hold the token.
      return null;
    }
    if (info?.host !== DAEMON_HOST || !Number.isInteger(info.port) || info.port! < 1 || info.port! > 65535 ||
        typeof info.token !== "string" || !/^[a-f0-9]{64}$/.test(info.token)) return null;
    // daemon.json survives a crash; a recorded process that is gone leaves nothing to ask.
    const { pid } = info as { pid?: unknown };
    if (typeof pid === "number" && !processExists(pid)) return null;
    return { host: info.host, port: info.port!, token: info.token };
  }

  /**
   * The daemon's answer, or undefined when nothing that is the daemon answers at that address (a stale file): no
   * listener, a refused token, or a reply that is not the daemon's JSON. 503 `starting` is the daemon's, and is returned.
   */
  async #send(info: Discovery, method: string, path: string, json: unknown): Promise<DaemonResponse | undefined> {
    try {
      const response = await fetch(`http://${info.host}:${info.port}${path}`, {
        method,
        headers: { authorization: `Bearer ${info.token}`, ...(json === undefined ? {} : { "content-type": "application/json" }) },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        signal: AbortSignal.timeout(this.#requestTimeoutMs),
        redirect: "error",
      });
      if (response.status === 401) return undefined;
      const text = await response.text();
      let body: unknown = null;
      try {
        body = text === "" ? null : JSON.parse(text);
      } catch {
        return undefined;
      }
      if (response.status >= 400 && typeof (body as { error?: { code?: unknown } } | null)?.error?.code !== "string") return undefined;
      return { status: response.status, body };
    } catch (error) {
      const code = causeCode(error);
      if (code !== undefined && NEVER_SENT.has(code)) return undefined;
      if (code !== undefined && LOST.has(code)) {
        if (method === "GET") return undefined;
        throw new DiffpanelToolError("daemon_unavailable",
          "The connection to the Diffpanel daemon was lost before it answered, so it is unknown whether the change was made. Read the review before trying again.", {}, { cause: error });
      }
      if ((error as Error | undefined)?.name === "TimeoutError") {
        throw new DiffpanelToolError("daemon_unavailable", `The Diffpanel daemon did not answer within ${this.#requestTimeoutMs} ms.`, {}, { cause: error });
      }
      throw error;
    }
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
    const launch = () => {
      const child = spawn(command, [...args], {
        detached: true, stdio: "ignore", env: { ...process.env, DIFFPANEL_HOME: this.#home },
      });
      child.once("error", (error) => { spawnError = error; });
      child.once("exit", () => { if (running === child) running = undefined; });
      child.unref();
      running = child;
    };
    launch();
    const deadline = Date.now() + this.#startTimeoutMs;
    while (Date.now() < deadline && !spawnError) {
      const info = await this.#discover();
      const response = info && await this.#send(info, "GET", "/api/reviews?state=open", undefined);
      if (info && response && response.status < 400) return info;
      // A serve that lost the lifetime lock to a daemon that is still stopping exits; try again until the deadline.
      if (!running && !response) {
        await sleep(RESPAWN_MS);
        launch();
      }
      await sleep(POLL_MS);
    }
    // Do not leave a daemon that never became ready behind.
    running?.kill();
    throw new DiffpanelToolError("daemon_unavailable",
      `No Diffpanel daemon answered and \`diffpanel serve\` did not publish one${spawnError ? ` (${spawnError.message})` : ` within ${this.#startTimeoutMs} ms`}. Run \`diffpanel serve\` and call the tool again.`,
      {}, { cause: spawnError });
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
      const { code, message } = (response.body as { error?: { code?: unknown; message?: unknown } } | null)?.error ?? {};
      // A daemon that is opening its store has not seen the request; wait for it.
      if (response.status === 503 && code === "starting" && Date.now() < deadline) {
        await sleep(POLL_MS);
        continue;
      }
      if (response.status >= 400) {
        throw new DiffpanelToolError(code as string, typeof message === "string" ? message : `The daemon answered HTTP ${response.status}.`, { status: response.status });
      }
      return response.body;
    }
  }
}
