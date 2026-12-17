import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DiffpanelToolError } from "./errors.js";

const REQUEST_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 15_000;
const POLL_MS = 50;
const UNREACHABLE = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CLOSED"]);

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

/** Review IDs travel in one path segment; the daemon spells the dot segments with a leading colon. */
export function apiReviewId(id: string): string {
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
    this.#command = options.daemonCommand ?? { command: process.execPath, args: [process.argv[1] ?? "", "serve"] };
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
    return info && typeof info.host === "string" && typeof info.port === "number" && typeof info.token === "string"
      ? { host: info.host, port: info.port, token: info.token }
      : null;
  }

  /** The daemon's answer, or undefined when nothing answers at that address or it refuses the token (a stale file). */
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
        // A body that is not JSON carries no error code.
      }
      return { status: response.status, body };
    } catch (error) {
      const code = causeCode(error);
      if (code !== undefined && UNREACHABLE.has(code)) return undefined;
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
    const child = spawn(command, [...args], {
      detached: true, stdio: "ignore", env: { ...process.env, DIFFPANEL_HOME: this.#home },
    });
    child.once("error", (error) => { spawnError = error; });
    child.unref();
    const deadline = Date.now() + this.#startTimeoutMs;
    while (Date.now() < deadline && !spawnError) {
      const info = await this.#discover();
      if (info && await this.#send(info, "GET", "/api/reviews?state=open", undefined)) return info;
      await sleep(POLL_MS);
    }
    throw new DiffpanelToolError("daemon_unavailable",
      `No Diffpanel daemon answered and \`diffpanel serve\` did not publish one${spawnError ? ` (${spawnError.message})` : ` within ${this.#startTimeoutMs} ms`}. Run \`diffpanel serve\` and call the tool again.`,
      {}, { cause: spawnError });
  }

  /** One request. A response with an error status becomes a tool error carrying the daemon's `error.code`. */
  async request(method: string, path: string, json?: unknown): Promise<unknown> {
    const current = await this.#discover();
    let response = current ? await this.#send(current, method, path, json) : undefined;
    if (!response) {
      response = await this.#send(await this.#start(), method, path, json);
      if (!response) throw new DiffpanelToolError("daemon_unavailable", "The Diffpanel daemon stopped answering. Run `diffpanel serve` and call the tool again.");
    }
    if (response.status >= 400) {
      const { code, message } = (response.body as { error?: { code?: unknown; message?: unknown } } | null)?.error ?? {};
      throw new DiffpanelToolError(typeof code === "string" ? code : "internal",
        typeof message === "string" ? message : `The daemon answered HTTP ${response.status}.`, { status: response.status });
    }
    return response.body;
  }
}
