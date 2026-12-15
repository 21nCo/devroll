import { readFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { aborted } from "node:util";
import { processIdentityStatus } from "@devfn/processes";
import {
  DAEMON_HOST, DaemonHttpError, sendEmpty, startLocalDaemon, type LocalDaemonInfo,
} from "@devroll/local-daemon";
import { defaultDiffpanelHome } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { extractBearerTokenFromHeader } from "@superfunctions/auth";
import { readIntEnv } from "@superfunctions/config";
import { handleReviewRoute, matchRoute, type ReviewRoute } from "./review-api.js";
import { servePage } from "./web.js";

const DEFAULT_PORT = 7377;
const MAX_PORT = 65535;
const STOP_TIMEOUT_MS = 5_000;
const STOP_POLL_MS = 25;
const webDirectory = join(dirname(createRequire(import.meta.url).resolve("@diffpanel/cli/package.json")), "dist", "web");

interface ReviewDaemonInfo extends LocalDaemonInfo {
  readonly lockOwnerToken: string;
}

function lockOwnerPath(home: string): string {
  return join(home, "daemon.lock", "owner.json");
}

function readToken(request: IncomingMessage, info: LocalDaemonInfo | undefined): string | null {
  const bearer = extractBearerTokenFromHeader(request.headers.authorization);
  if (!info) return bearer;
  const { headers } = request;
  const origin = `http://${info.host}:${info.port}`;
  if (headers.origin !== undefined && headers.origin !== origin) return bearer;

  // Follow a review link even from another site. Only top-level page navigation can bootstrap the shell.
  const method = request.method ?? "";
  const path = URL.parse(request.url ?? "", origin)?.pathname ?? "";
  const route = matchRoute(method, path);
  const navigation = route.kind === "found" && route.name === "page" && method === "GET" &&
    headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document";
  const sameOrigin = headers["sec-fetch-site"] === "same-origin" &&
    (method === "GET" || method === "HEAD" || headers.origin === origin);
  if (!sameOrigin && !navigation) return bearer;

  // Posted links open without a secret. Fetch Metadata and Origin identify same-origin browser
  // requests, but a local non-browser process can forge them (ROLL-167). The shared daemon still
  // checks Host, and shutdown requires a bearer credential.
  delete headers.origin;
  delete headers["sec-fetch-site"];
  return request.headers.authorization === undefined ? info.token : bearer;
}

function starting(): DaemonHttpError {
  return new DaemonHttpError(503, "starting", "Diffpanel is starting");
}

export async function startReviewDaemon({
  home = defaultDiffpanelHome(), port = DEFAULT_PORT, assets = webDirectory,
} = {}) {
  if (port === 80) {
    throw new Error("Diffpanel cannot use port 80 because HTTP clients omit it from the Host header.");
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  const streams = new AbortController();
  const pending = new Set<Promise<void>>();
  let info: LocalDaemonInfo | undefined;
  let store: ReviewStore | undefined;
  let openingStore: Promise<void> | undefined;
  const daemon = await startLocalDaemon<ReviewRoute, ReviewDaemonInfo>({
    name: "Diffpanel",
    dataDirectory: home,
    port,
    describe(address) {
      // The shared daemon calls describe under the lifetime lock, before publishing discovery.
      const owner = parseLockOwner(readFileSync(lockOwnerPath(home), "utf8"));
      if (owner?.pid !== process.pid) throw new Error("Invalid Diffpanel daemon lock owner");
      info = address;
      openingStore = ReviewStore.open(home).then((opened) => {
        store = opened;
      });
      // The store starts under the daemon lock. Surface a startup error once discovery completes.
      void openingStore.catch(() => undefined);
      return { ...address, lockOwnerToken: owner.token };
    },
    readToken: (request) => readToken(request, info),
    async onClose() {
      streams.abort();
      await Promise.allSettled(pending);
      await openingStore?.catch(() => undefined);
      await store?.close();
    },
    routes: {
      match: matchRoute,
      async handle(route, context) {
        if (!context.ready()) throw starting();
        if (route === "stop") {
          if (!extractBearerTokenFromHeader(context.request.headers.authorization)) {
            throw new DaemonHttpError(401, "unauthorized", "A daemon token is required");
          }
          sendEmpty(context.response, 204, { ...context.headers, connection: "close" });
          streams.abort();
          context.shutdown();
          return;
        }
        if (route === "page" || route === "asset") return servePage(route, context, assets);
        // Attach body listeners immediately for accepted writes.
        if (!store) throw starting();
        const operation = handleReviewRoute(route, context, store, streams.signal);
        pending.add(operation);
        try {
          await operation;
        } finally {
          pending.delete(operation);
        }
      },
    },
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") throw new Error(`Diffpanel port ${port} is already in use.`, { cause: error });
    throw error;
  });
  try {
    await openingStore;
    return {
      ...daemon,
      close() {
        streams.abort();
        return daemon.close();
      },
    };
  } catch (error) {
    await daemon.close();
    throw error;
  }
}

type Discovery = Pick<ReviewDaemonInfo, "host" | "port" | "token" | "lockOwnerToken">;

interface LockOwner {
  token: string;
  pid: number;
  birthSignature?: string;
  createdAt: string;
}

function parseLockOwner(contents: string | null): LockOwner | null {
  if (contents === null) return null;
  try {
    const owner = JSON.parse(contents) as Partial<LockOwner> | null;
    if (typeof owner?.token === "string" && owner.token !== "" &&
        typeof owner.pid === "number" && Number.isInteger(owner.pid) && owner.pid > 0 && owner.pid <= 0x7fffffff &&
        (owner.birthSignature === undefined || typeof owner.birthSignature === "string") &&
        typeof owner.createdAt === "string" && Number.isFinite(Date.parse(owner.createdAt))) {
      return { token: owner.token, pid: owner.pid, birthSignature: owner.birthSignature, createdAt: owner.createdAt };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return null;
}

async function readOptional(path: string, signal: AbortSignal): Promise<string | null> {
  try {
    return await readFile(path, { encoding: "utf8", signal });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function readDiscovery(home: string, signal: AbortSignal): Promise<Discovery | null> {
  const contents = await readOptional(join(home, "daemon.json"), signal);
  if (contents === null) return null;
  const info = JSON.parse(contents) as Partial<Discovery> | null;
  if (info?.host === DAEMON_HOST && typeof info.port === "number" &&
      Number.isInteger(info.port) && info.port > 0 && info.port <= MAX_PORT &&
      typeof info.token === "string" && /^[a-f0-9]{64}$/.test(info.token) &&
      typeof info.lockOwnerToken === "string" && info.lockOwnerToken !== "") {
    return { host: info.host, port: info.port, token: info.token, lockOwnerToken: info.lockOwnerToken };
  }
  throw new Error("Invalid Diffpanel daemon file");
}

async function isStartingResponse(response: Response): Promise<boolean> {
  if (response.status !== 503) {
    await response.body?.cancel();
    return false;
  }
  const body = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
  return body?.error?.code === "starting";
}

export async function stopReviewDaemon(home = defaultDiffpanelHome()): Promise<boolean> {
  const signal = AbortSignal.timeout(STOP_TIMEOUT_MS);
  const ownerPath = lockOwnerPath(home);
  const readOwner = async () => parseLockOwner(await readOptional(ownerPath, signal));

  try {
    const owner = await readOwner();
    if (!owner) return false;
    const identity = await Promise.race([
      processIdentityStatus(owner.pid, owner.birthSignature, owner.createdAt),
      aborted(signal, owner).then(() => signal.throwIfAborted()),
    ]);
    if (identity === "exited" || identity === "identity-mismatch") return false;

    let waitingForRelease = false;
    for (;;) {
      const info = await readDiscovery(home, signal);
      const currentOwner = await readOwner();
      if (currentOwner?.token !== owner.token) {
        // Discovery normally disappears before the lock is released. A replacement
        // can already have published by this point, including in the same process.
        if (info?.lockOwnerToken !== owner.token) return true;
      } else if (info?.lockOwnerToken === owner.token && !waitingForRelease) {
        const response = await fetch(`http://${info.host}:${info.port}/shutdown`, {
          method: "POST",
          headers: { authorization: `Bearer ${info.token}` },
          redirect: "error",
          signal,
        }).catch((error: Error) => {
          if ((error.cause as NodeJS.ErrnoException | undefined)?.code === "ECONNREFUSED") return null;
          throw error;
        });
        if (response === null || response.status === 204) {
          waitingForRelease = true;
        } else if (!await isStartingResponse(response)) {
          throw new Error(`Diffpanel daemon refused to stop (HTTP ${response.status}).`);
        }
      }
      await sleep(STOP_POLL_MS, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted) throw new Error(`Timed out stopping the Diffpanel daemon after ${STOP_TIMEOUT_MS} ms.`, { cause: error });
    throw error;
  }
}

export async function serve({ port, stop }: { port?: string; stop?: boolean }): Promise<void> {
  if (stop) {
    if (port !== undefined) throw new Error("--stop uses the running daemon's port.");
    process.stdout.write(await stopReviewDaemon() ? "Diffpanel daemon stopped.\n" : "No Diffpanel daemon is running.\n");
    return;
  }

  const selectedPort = port === undefined
    ? readIntEnv("DIFFPANEL_PORT", { defaultValue: DEFAULT_PORT, min: 0, max: MAX_PORT })
    : Number(port);
  if (port !== undefined && (!/^\d+$/.test(port) || selectedPort > MAX_PORT)) {
    throw new Error(`Expected a port from 0 to ${MAX_PORT}.`);
  }
  const daemon = await startReviewDaemon({ port: selectedPort });
  const close = () => void daemon.close().catch((error: unknown) => {
    process.stderr.write(`diffpanel: ${String(error)}\n`);
    process.exitCode = 1;
  });
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  try {
    process.stdout.write(`${daemon.url}\n`);
    await daemon.closed;
  } finally {
    process.removeListener("SIGINT", close);
    process.removeListener("SIGTERM", close);
  }
}
