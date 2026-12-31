import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { designplaneEndpoints } from "@designplane/core";
import { openFileUrl, readDaemonInfo, type DesignplaneDaemonInfo } from "@designplane/core/node";

/** How to reach a project's daemon. The token stays in the dev server's process. */
export interface DaemonAccess {
  /** `http://127.0.0.1:<port>`. */
  readonly daemonUrl: string;
  readonly token: string;
  /** Where the daemon serves the canvas. */
  readonly canvasUrl: string;
  /** The address a person opens the canvas with: a file only they can read. */
  readonly openUrl: string;
  /** True when this process runs the daemon. */
  readonly started: boolean;
}

/** What the dev server tells the daemon about itself. */
export interface Registration {
  /** Every origin the dev server's pages may have. */
  readonly origins: readonly string[];
  /** The origin tiles are loaded from, when known. */
  readonly devServerOrigin: string | null;
  /** The base path the dev server serves from (`/app/`); `/` when left out. The daemon asks for a frame's module below it. */
  readonly devServerBase?: string;
}

/** A daemon this process started, as far as the link uses it. */
export interface StartedDaemon {
  close?(): Promise<void> | void;
}

export type StartDaemon = (projectRoot: string) => Promise<StartedDaemon>;

export interface DaemonLinkOptions {
  /** Starts a daemon in this process. Defaults to the one `@designplane/cli` exports. */
  readonly start?: StartDaemon;
  /** Reads the project's `daemon.json`. Defaults to `readDaemonInfo` of `@designplane/core/node`. */
  readonly readInfo?: (projectRoot: string) => Promise<DesignplaneDaemonInfo | null>;
  /** How long one request to a daemon may take. */
  readonly requestTimeoutMs?: number;
  /** How long a daemon started here may take to write its `daemon.json`. */
  readonly startWaitMs?: number;
}

/** `@designplane/cli` is not installed where the plugin or the project can load it. */
export class CliMissingError extends Error {
  constructor(options?: ErrorOptions) {
    super("@designplane/cli is not installed", options);
    this.name = "CliMissingError";
  }
}

const CLI_DAEMON_MODULE = "@designplane/cli/daemon";
const POLL_MS = 50;

function isNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED";
}

/** Loads the CLI's daemon module from the plugin's own dependencies, else from the project's. */
async function importCliDaemon(projectRoot: string): Promise<unknown> {
  // A variable specifier: the CLI is found when the dev server runs, never bundled or type-checked here.
  const specifier = CLI_DAEMON_MODULE;
  try {
    return await import(/* @vite-ignore */ specifier);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  let file: string;
  try {
    file = createRequire(join(projectRoot, "package.json")).resolve(specifier);
  } catch (error) {
    throw new CliMissingError({ cause: error });
  }
  return import(/* @vite-ignore */ pathToFileURL(file).href);
}

/** Starts the project's daemon in this process through `@designplane/cli`. Throws {@link CliMissingError} without it. */
export const startDaemonFromCli: StartDaemon = async (projectRoot) => {
  const loaded = await importCliDaemon(projectRoot) as { startDesignplaneDaemon?: (options: { projectRoot: string }) => Promise<StartedDaemon> };
  if (typeof loaded.startDesignplaneDaemon !== "function") {
    throw new Error(`${CLI_DAEMON_MODULE} does not export startDesignplaneDaemon; update @designplane/cli and @designplane/vite to the same version`);
  }
  return loaded.startDesignplaneDaemon({ projectRoot });
};

/** A daemon this process runs, shared by every dev server of its project in the process. */
interface OwnedDaemon {
  users: number;
  readonly daemon: Promise<StartedDaemon>;
}

// On globalThis, so two copies of this module (a config loaded twice) still share one daemon per project.
const OWNED_KEY = Symbol.for("@designplane/vite.ownedDaemons");
const globals = globalThis as unknown as Record<symbol, Map<string, OwnedDaemon> | undefined>;
const owned = (globals[OWNED_KEY] ??= new Map<string, OwnedDaemon>());

/** One use of an owned daemon. Releasing the last use closes the daemon. */
type Release = () => Promise<void>;

function useOwned(projectRoot: string, start: StartDaemon | null): Release | null {
  let entry = owned.get(projectRoot);
  if (!entry) {
    if (!start) return null;
    const created: OwnedDaemon = { users: 0, daemon: start(projectRoot) };
    // A daemon that did not start is not handed out again.
    created.daemon.catch(() => {
      if (owned.get(projectRoot) === created) owned.delete(projectRoot);
    });
    owned.set(projectRoot, created);
    entry = created;
  }
  const used = entry;
  used.users += 1;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    used.users -= 1;
    if (used.users > 0) return;
    if (owned.get(projectRoot) === used) owned.delete(projectRoot);
    const daemon = await used.daemon.catch(() => null);
    await daemon?.close?.();
  };
}

type Outcome = { readonly result: "ok" } | { readonly result: "gone" | "late" | "failed"; readonly detail: string };

const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * One dev server's connection to its project's Designplane daemon. It uses the daemon `.designplane/daemon.json`
 * names while that daemon answers, otherwise starts one in this process, and registers the dev server's origins with
 * it. A daemon started here stops when the last dev server in the process that uses it closes.
 */
export class DaemonLink {
  readonly #root: string;
  readonly #start: StartDaemon;
  readonly #readInfo: (projectRoot: string) => Promise<DesignplaneDaemonInfo | null>;
  readonly #requestTimeoutMs: number;
  readonly #startWaitMs: number;
  #projectRoot: string | undefined;
  #release: Release | null = null;
  /** Serializes connects, so page loads that arrive together start at most one daemon. */
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(projectRoot: string, options: DaemonLinkOptions = {}) {
    this.#root = resolve(projectRoot);
    this.#start = options.start ?? startDaemonFromCli;
    this.#readInfo = options.readInfo ?? readDaemonInfo;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 2000;
    this.#startWaitMs = options.startWaitMs ?? 5000;
  }

  /**
   * Makes sure a daemon serves the project and knows the dev server's origins, and returns how to reach it. Every
   * call registers again, so a daemon that restarted since (a new port and token) is found.
   */
  connect(registration: Registration): Promise<DaemonAccess> {
    const result = this.#queue.then(() => this.#connect(registration));
    this.#queue = result.catch(() => undefined);
    return result;
  }

  /** Releases a daemon this link started. Idempotent; `connect` fails afterwards. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#queue;
    const release = this.#release;
    this.#release = null;
    await release?.();
  }

  async #connect(registration: Registration): Promise<DaemonAccess> {
    if (this.#closed) throw new Error("The Designplane dev server link is closed");
    if (registration.origins.length === 0) throw new Error("The dev server has no origin to register with the Designplane daemon");
    this.#projectRoot ??= await realpath(this.#root).catch(() => this.#root);
    const projectRoot = this.#projectRoot;

    const running = await this.#viaDaemonFile(projectRoot, registration);
    if (running) return running;
    // What this link held is gone: let it go, so a new daemon can start.
    const stale = this.#release;
    this.#release = null;
    await stale?.();

    this.#release = useOwned(projectRoot, this.#start);
    const deadline = Date.now() + this.#startWaitMs;
    try {
      await owned.get(projectRoot)?.daemon;
      for (;;) {
        const access = await this.#viaDaemonFile(projectRoot, registration);
        if (access) return access;
        if (Date.now() >= deadline) throw new Error("The Designplane daemon started but did not write .designplane/daemon.json in time");
        await delay(POLL_MS);
      }
    } catch (error) {
      const failed = this.#release;
      this.#release = null;
      await failed?.();
      throw error;
    }
  }

  /** The daemon `daemon.json` names, once it took the registration; `null` when there is none or it is gone. */
  async #viaDaemonFile(projectRoot: string, registration: Registration): Promise<DaemonAccess | null> {
    const info = await this.#readInfo(projectRoot);
    // A daemon.json that came with a copied folder names the daemon of the project it was copied from.
    if (!info || info.projectRoot !== projectRoot) return null;
    const daemonUrl = `http://${info.host}:${info.port}`;
    let outcome = await this.#register(daemonUrl, info.token, registration);
    // On a busy machine the daemon may only have been slow.
    if (outcome.result === "late") outcome = await this.#register(daemonUrl, info.token, registration);
    if (outcome.result === "gone") return null;
    if (outcome.result !== "ok") {
      throw new Error(`The Designplane daemon at ${daemonUrl} ${outcome.detail} when this dev server registered its origins`);
    }
    // A daemon another dev server of this process started is kept alive by this one too.
    this.#release ??= useOwned(projectRoot, null);
    return { daemonUrl, token: info.token, canvasUrl: `${daemonUrl}/`, openUrl: openFileUrl(projectRoot), started: this.#release !== null };
  }

  async #register(daemonUrl: string, token: string, registration: Registration): Promise<Outcome> {
    const { origins, devServerOrigin, devServerBase = "/" } = registration;
    // The base goes with the origin it belongs to, and only when it is not the root every daemon assumes.
    const named = devServerOrigin === null ? {} : { devServerOrigin, ...(devServerBase === "/" ? {} : { devServerBase }) };
    let response: Response;
    try {
      response = await fetch(`${daemonUrl}${designplaneEndpoints.registerOrigins.path}`, {
        method: designplaneEndpoints.registerOrigins.method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ origins, ...named }),
        signal: AbortSignal.timeout(this.#requestTimeoutMs),
      });
    } catch (error) {
      const name = (error as { name?: unknown } | null)?.name;
      // A busy daemon may answer the next time; nothing listening will not.
      return name === "TimeoutError" || name === "AbortError"
        ? { result: "late", detail: "did not answer in time" }
        : { result: "gone", detail: "did not answer" };
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { result: "ok" };
    // Another server on the old port, or a daemon with a new token: the file is stale.
    if ([401, 403, 404, 503].includes(response.status)) return { result: "gone", detail: `answered HTTP ${response.status}` };
    return { result: "failed", detail: `answered HTTP ${response.status}` };
  }
}
