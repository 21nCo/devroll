import { spawn } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { mkdir, open, readFile, stat } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { aborted } from "node:util";
import { isFetchBlockedPort } from "@devroll/dev/ports";
import { processIdentityStatus } from "@devroll/dev/processes";
import { ensurePlainNames } from "@devroll/dev/proxy/attach";
import {
  createPageAccess, DAEMON_HOST, daemonOrigin, DaemonHttpError, sendEmpty, startLocalDaemon, type LocalDaemonInfo,
} from "@devroll/local-daemon";
import { hostProgram } from "@diffpanel/git";
import { assertDiffpanelStorageOwner, defaultDiffpanelHome, DiffpanelStore } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { extractBearerTokenFromHeader } from "@superfunctions/auth";
import { readIntEnv } from "@superfunctions/config";
import { rendererFrom, type ExportRenderer, type ExportServices } from "../export/export.js";
import { librarySource } from "../export/screenshots.js";
import { HostScanner } from "../host/editors.js";
import { SettingsStore } from "../host/settings.js";
import { LINEAR_KEY_VARIABLE, linearKeyFromEnvironment } from "../basis/linear-basis.js";
import type { HostServices } from "../host/api.js";
import { pageRoutes } from "./page-routes.js";
import { ASK_PATH, handleReviewRoute, linkOrigin, matchRoute, type ReviewRoute } from "./review-api.js";
import { startSignpost } from "./signpost.js";
import { webDirectory } from "../web-directory.js";
import { sendPageRefusal, servePage } from "./web.js";
import { attachToDevFn, type Attached } from "./devfn-proxy.js";
import { startAutoArchive, type AutoArchiveSchedule } from "./auto-archive.js";

const PLAIN_NAME = "diffpanel";
const DEFAULT_PORT = 7377;
const MAX_PORT = 65535;
const STOP_TIMEOUT_MS = 5_000;
const STOP_POLL_MS = 25;
// The ownerless recovery threshold used by @devroll/dev/ports withFileLock.
const OWNERLESS_LOCK_STALE_MS = 300_000;

interface ReviewDaemonInfo extends LocalDaemonInfo {
  /** The port of posted links, which stays the same. `port` is new at each start. */
  readonly linkPort?: number;
  readonly lockOwnerToken: string;
}

function lockOwnerPath(home: string): string {
  return join(home, "daemon.lock", "owner.json");
}

const isRoute = (name: ReviewRoute, path: string) => {
  const route = matchRoute("GET", path);
  return route.kind === "found" && route.name === name;
};

/** The file that opens the review app. Only the account that runs the daemon can read it. */
export const openFilePath = (home: string) => join(home, "open.html");

function starting(): DaemonHttpError {
  return new DaemonHttpError(503, "starting", "Diffpanel is starting");
}

function assertUsablePort(port: number): void {
  if (port === 80) {
    throw new Error("Diffpanel cannot use port 80 because HTTP clients omit it from the Host header.");
  }
  if (isFetchBlockedPort(port)) {
    throw new Error(`Diffpanel cannot use port ${port} because browsers and fetch block it.`);
  }
}

/** Reads the Linear key once and removes it from the environment, so no child process inherits it. */
function takeLinearKey(): string | undefined {
  const key = linearKeyFromEnvironment();
  delete process.env[LINEAR_KEY_VARIABLE];
  return key;
}

export async function startReviewDaemon({
  home = defaultDiffpanelHome(), port = 0, linkPort, assets = webDirectory, renderer = rendererFrom(assets), now = () => new Date(),
  extraHosts = () => [], onClose, openPage = openInBrowser,
}: {
  home?: string; assets?: string;
  /**
   * The reviews' own port, by default a free one that is new at each start: another account may have listened on an
   * earlier one and left something in the browser for that address.
   */
  port?: number;
  /** The port of posted links, which only sends them on. Without it links name the reviews' own port. */
  linkPort?: number;
  /** Loads the export renderer; the one in the review app folder (`assets`) when left out. */
  renderer?: () => Promise<ExportRenderer>;
  /** The clock an export is stamped with and the auto-archive pass counts ages from. */
  now?: () => Date;
  /** Exact hosts of the https proxy in front of `linkPort`, accepted there besides its loopback address. */
  extraHosts?: () => readonly string[];
  /** Runs while the daemon closes, before it gives up its lifetime lock. */
  onClose?: () => Promise<void>;
  /** Opens the private file in the user's browser when a page without the key asks for it. */
  openPage?: (file: string) => void | Promise<void>;
} = {}) {
  for (const wanted of [port, linkPort ?? 0]) assertUsablePort(wanted);
  home = assertDiffpanelStorageOwner(home);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const streams = new AbortController();
  const pending = new Set<Promise<void>>();
  const host: HostServices = {
    scanner: new HostScanner(),
    settings: new SettingsStore(home),
    linear: { apiKey: takeLinearKey() },
    async capturedRoots() {
      // A busy or damaged run library must not stop the repository list.
      try {
        return DiffpanelStore.readRepositoryRoots(home);
      } catch {
        return [];
      }
    },
  };
  const exportServices: ExportServices = {
    renderer, now, directory: join(home, "exports"), screenshots: () => librarySource(home),
    onError: (error) => process.stderr.write(`diffpanel: submit export failed: ${String(error)}\n`),
    async onSummary(summary) {
      const line = `diffpanel: ${summary}\n`;
      // A pipe can fail after write returns. Keep the listener through that write's error event.
      const stderr = process.stderr;
      const ignore = () => undefined;
      try {
        stderr.once("error", ignore);
        stderr.write(line, (error) => {
          if (error) setImmediate(() => stderr.off("error", ignore));
          else stderr.off("error", ignore);
        });
      } catch {
        stderr.off("error", ignore);
      }
      try {
        const log = await open(join(home, "daemon.log"),
          constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try {
          const file = await log.stat();
          if (file.isFile() && file.nlink === 1) await log.writeFile(line);
        } finally {
          await log.close();
        }
      } catch {
        // The summary is informational. An unavailable log must not affect a committed export.
      }
    },
  };
  const openFile = openFilePath(home);
  const access = createPageAccess({
    openFile, askPath: ASK_PATH,
    // With a slash at its end a page is not found, which holds nothing back.
    isPage: (path) => isRoute("page", path.replace(/(?<=.)\/$/, "")),
    isAsset: (path) => isRoute("asset", path),
    isPicture: (path) => isRoute("library-image", path) || isRoute("library-diff-mask", path),
  });
  const handlePageRoute = pageRoutes(access, host.settings, () => openPage(openFile));
  let signpost: Server | undefined;
  let store: ReviewStore | undefined;
  let openingStore: Promise<void> | undefined;
  let autoArchive: AutoArchiveSchedule | undefined;
  const daemon = await startLocalDaemon<ReviewRoute, ReviewDaemonInfo>({
    name: "Diffpanel",
    dataDirectory: home,
    port,
    async describe(address) {
      // The shared daemon calls describe under the lifetime lock, before publishing discovery.
      assertUsablePort(address.port);
      const owner = parseLockOwner(readFileSync(lockOwnerPath(home), "utf8"));
      if (owner?.pid !== process.pid) throw new Error("Invalid Diffpanel daemon lock owner");
      access.listening(address);
      if (linkPort !== undefined) {
        signpost = await startSignpost(linkPort, daemonOrigin(address), extraHosts);
        linkPort = (signpost.address() as AddressInfo).port;
        assertUsablePort(linkPort);
      }
      openingStore = ReviewStore.open(home).then((opened) => {
        store = opened;
      });
      // The store starts under the daemon lock. Surface a startup error once discovery completes.
      void openingStore.catch(() => undefined);
      await access.publish();
      return { ...address, lockOwnerToken: owner.token, ...(linkPort !== undefined && { linkPort }) };
    },
    readToken: (request) => access.readToken(request),
    refuseServiceWorker: sendPageRefusal,
    async onClose() {
      streams.abort();
      autoArchive?.stop();
      signpost?.close();
      signpost?.closeAllConnections();
      // Every step runs even when an earlier one fails; the first error is the one to report.
      const errors: unknown[] = [];
      for (const step of [
        () => access.close(), () => onClose?.(), () => autoArchive?.idle(), () => Promise.allSettled(pending),
        () => openingStore?.catch(() => undefined), () => store?.close(),
      ]) {
        try {
          await step();
        } catch (error) {
          errors.push(error);
        }
      }
      for (const error of errors.slice(1)) {
        // The whole report is guarded: nothing in it may replace the first error, which still has to be thrown.
        try {
          let reason = "an error that cannot be shown as text";
          try {
            // All control characters and the two Unicode separators: which of them break a line depends on the reader.
            reason = String(error).replace(/[\p{Cc}\u2028\u2029]+\s*/gu, " ");
          } catch { /* Keep the fallback. */ }
          // A closed pipe fails later, as an event that ends the process when nothing listens. The listener goes
          // only after a good write: a failed one calls back before its event.
          const ignore = () => undefined;
          process.stderr.on("error", ignore);
          process.stderr.write(`diffpanel: closing also failed: ${reason}\n`, (error) => {
            if (!error) process.stderr.off("error", ignore);
          });
        } catch { /* This report is lost; the first error is not. */ }
      }
      if (errors.length > 0) throw errors[0];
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
          autoArchive?.stop();
          streams.abort();
          context.shutdown();
          return;
        }
        if (route === "open" || route === "prove" || route === "ask" || route === "page-state" || route === "keep") return handlePageRoute(route, context);
        if (route === "page" || route === "asset") return servePage(route, context, assets);
        // Attach body listeners immediately for accepted writes.
        if (!store) throw starting();
        const operation = handleReviewRoute(route, context, store, streams.signal, host, exportServices);
        pending.add(operation);
        try {
          await operation;
        } finally {
          pending.delete(operation);
        }
      },
    },
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") throw new Error(`Diffpanel port ${port || linkPort} is already in use.`, { cause: error });
    throw error;
  });
  try {
    await openingStore;
    if (streams.signal.aborted) throw new Error("Diffpanel daemon stopped during startup.");
    // Once now, then hourly. Another serve process may run the same pass; the store keeps that idempotent.
    autoArchive = startAutoArchive(async () => {
      if (!store || streams.signal.aborted) return;
      await store.autoArchive({ olderThanDays: (await host.settings.read()).autoArchiveDays, now: now() });
    }, (error) => process.stderr.write(`diffpanel: auto-archive failed: ${String(error)}\n`));
    return {
      ...daemon,
      close() {
        autoArchive?.stop();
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
type ShutdownAttempt = { outcome?: "retry" | "wait" | { error: unknown } };

interface LockOwner {
  token: string;
  pid: number;
  birthSignature?: string;
  createdAt: string;
}

function parseLockOwner(contents: string): LockOwner | null {
  try {
    const owner = JSON.parse(contents) as Partial<LockOwner> | null;
    if (typeof owner?.token === "string" && owner.token !== "" &&
        typeof owner.pid === "number" && Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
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

async function hasFreshLockDirectory(path: string): Promise<boolean> {
  try {
    return Date.now() - (await stat(path)).mtimeMs <= OWNERLESS_LOCK_STALE_MS;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readDiscovery(home: string, signal: AbortSignal): Promise<Discovery | null> {
  const contents = await readOptional(join(home, "daemon.json"), signal);
  if (contents === null) return null;
  let info: Partial<Discovery> | null;
  try {
    info = JSON.parse(contents) as Partial<Discovery> | null;
  } catch {
    // JSON parse errors can quote the discovery file, which contains the daemon token.
    info = null;
  }
  if (info?.host === DAEMON_HOST && typeof info.port === "number" &&
      Number.isInteger(info.port) && info.port > 0 && info.port <= MAX_PORT &&
      typeof info.token === "string" && /^[a-f0-9]{64}$/.test(info.token) &&
      typeof info.lockOwnerToken === "string" && info.lockOwnerToken !== "") {
    return { host: info.host, port: info.port, token: info.token, lockOwnerToken: info.lockOwnerToken };
  }
  throw new Error("Invalid Diffpanel daemon file");
}

async function requestShutdown(
  info: Discovery, signal: AbortSignal, recordHttpRefusal: (error: Error) => void,
): Promise<"retry" | "wait"> {
  try {
    const response = await fetch(`http://${info.host}:${info.port}/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${info.token}` },
      redirect: "error",
      signal,
    });
    if (response.status === 204) return "wait";
    const refusal = new Error(`Diffpanel daemon refused to stop (HTTP ${response.status}).`);
    recordHttpRefusal(refusal);
    if (response.status === 503) {
      const body = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }) as { error?: { code?: unknown } } | null;
      if (body?.error?.code === "starting") return "retry";
      // The shared daemon uses this response while its listener is shutting down.
      if (body?.error?.code === "internal") return "wait";
    } else {
      await response.body?.cancel();
    }
    throw refusal;
  } catch (error) {
    // A transport failure may occur before the daemon receives the request.
    const failure = error as (NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException }) | null;
    const code = failure?.cause?.code ?? failure?.code;
    if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") return "retry";
    throw error;
  }
}

export async function stopReviewDaemon(home = defaultDiffpanelHome()): Promise<boolean> {
  const signal = AbortSignal.timeout(STOP_TIMEOUT_MS);
  const shutdown = new AbortController();
  const requestSignal = AbortSignal.any([signal, shutdown.signal]);
  const ownerPath = lockOwnerPath(home);
  const readOwner = async (): Promise<LockOwner | "unresolved" | null> => {
    const contents = await readOptional(ownerPath, signal);
    return contents === null ? null : parseLockOwner(contents) ?? "unresolved";
  };
  let discoveryError: unknown;
  let httpRefusal: Error | undefined;
  let attempt: ShutdownAttempt | undefined;

  try {
    let owner = await readOwner();
    // mkdir and owner publication are separate. A malformed record also holds the lock.
    while (owner === "unresolved" || (owner === null && await hasFreshLockDirectory(dirname(ownerPath)))) {
      await sleep(STOP_POLL_MS, undefined, { signal });
      owner = await readOwner();
    }
    signal.throwIfAborted();
    if (!owner) return false;
    const deadline = aborted(signal, signal);
    const isLive = async (record: LockOwner) => {
      const identity = await Promise.race([
        processIdentityStatus(record.pid, record.birthSignature, record.createdAt),
        deadline,
      ]);
      signal.throwIfAborted();
      return identity === "running" || identity === "unverified";
    };
    if (!await isLive(owner)) return false;

    const ownerToken = owner.token;
    const stillOwnsLock = async () => {
      const current = await readOwner();
      if (current === "unresolved") return current;
      // withFileLock removes the directory atomically; a published record does not disappear before release.
      return current?.token === ownerToken && await isLive(current);
    };

    let waitingForRelease = false;
    for (;;) {
      // Take the outcome before rechecking discovery and ownership. While the
      // request is pending, continue polling so a hung peer cannot delay stop.
      const outcome = attempt?.outcome;
      const info = waitingForRelease
        ? undefined
        : await readDiscovery(home, signal).catch((error: unknown) => {
          if (signal.aborted) throw error;
          // An unreadable record does not prove that discovery was withdrawn.
          discoveryError = error;
          return undefined;
        });
      const ownsLock = await stillOwnsLock();
      if (ownsLock === false) return true;
      if (attempt && info !== undefined && info?.lockOwnerToken !== ownerToken) {
        // The peer at the port can change before discovery is withdrawn.
        // Once withdrawn, poll only for release of the original lock.
        shutdown.abort();
        waitingForRelease = true;
      } else if (ownsLock === true && info?.lockOwnerToken === ownerToken) {
        if (outcome === "wait") waitingForRelease = true;
        // Keep refusals as timeout evidence. Only retry outcomes permit another POST.
        if (!attempt || outcome === "retry") {
          const next: ShutdownAttempt = {};
          attempt = next;
          void requestShutdown(info, requestSignal, (error) => { httpRefusal = error; }).then(
            (result) => { next.outcome = result; },
            (error: unknown) => {
              if (!requestSignal.aborted) next.outcome = { error };
            },
          );
        }
      }
      await sleep(STOP_POLL_MS, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    shutdown.abort();
  }
  const outcome = attempt?.outcome;
  const cause = typeof outcome === "object" ? outcome.error : httpRefusal ?? discoveryError;
  const message = `Timed out stopping the Diffpanel daemon after ${STOP_TIMEOUT_MS} ms`;
  const detail = cause instanceof Error && cause.message;
  throw new Error(detail ? `${message}: ${detail}` : `${message}.`, { cause });
}

interface ServedAddress {
  readonly url: string;
  /** `Host` values that DevFn's proxy forwards for this address. */
  readonly hosts: readonly string[];
  /** Why the address is not the plain name without a port. */
  readonly reason?: string;
}

/** The home directory of the system account, whatever `HOME` says; none when the account has no entry, as in some containers. */
function accountHome(): string | undefined {
  try {
    return userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The one library folder that may have the plain name: the default for the system account, without any variable that
 * moves the library. `XDG_DATA_HOME` and `HOME` are such variables: two libraries under different values would otherwise
 * both count as the standard one.
 */
export function standardLibraryFolder(
  environment = process.env, platform = process.platform, homeDirectory = accountHome(),
): string | undefined {
  return homeDirectory === undefined ? undefined : defaultDiffpanelHome(
    { ...environment, DIFFPANEL_HOME: undefined, CONDUCTOR_HOME: undefined, XDG_DATA_HOME: undefined }, platform, homeDirectory,
  );
}

/** Whether two paths name one folder on disk, through links and other spellings of its path. */
async function isSameFolder(path: string, other: string): Promise<boolean> {
  try {
    const [one, two] = await Promise.all([stat(path, { bigint: true }), stat(other, { bigint: true })]);
    return one.dev === two.dev && one.ino === two.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Puts the daemon on `https://diffpanel.localhost` through DevFn; its loopback address when no proxy can serve that.
 * Only the library in the standard folder gets the name. If libraries took turns on it, a tab left open from one would
 * read from and write to the next.
 */
async function attachPlainName(
  home: string, daemon: { info: ReviewDaemonInfo }, interactive: boolean, signal: AbortSignal,
  /** Receives the claim on the name as soon as it begins, so that a stop can wait for it and release it. */
  onClaim: (claim: Promise<Attached>) => void,
): Promise<ServedAddress> {
  const loopback = (reason: string): ServedAddress => ({ url: linkOrigin(daemon.info), hosts: [], reason });
  let setupReason: string | undefined;
  try {
    const standardHome = standardLibraryFolder();
    if (standardHome === undefined) {
      return loopback(`https://${PLAIN_NAME}.localhost is only for the library in the standard folder, and this account has no home directory.`);
    }
    if (!await isSameFolder(home, standardHome)) {
      return loopback(`https://${PLAIN_NAME}.localhost is only for the library in the standard folder, ${standardHome}.`);
    }
    const plainNames = await ensurePlainNames({ app: PLAIN_NAME, interactive, signal });
    if (!plainNames.ready) setupReason = plainNames.reason;
    const target = { name: PLAIN_NAME, port: daemon.info.linkPort ?? daemon.info.port, signal };
    const claim = attachToDevFn(target, plainNames);
    onClaim(claim);
    const attached = await claim;
    if (attached.fallback) return loopback(attached.reason);
    return {
      url: attached.url,
      hosts: [attached.hostname, ...attached.urls.map((url) => new URL(url).host)],
      reason: attached.reason ?? setupReason,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return loopback(setupReason ? `${message} ${setupReason}` : message);
  }
}

/* The interactive caller supplies the private opening file. Its contents stay out of process arguments. */
export async function openInBrowser(target: string, platform = process.platform): Promise<void> {
  const [command, ...args] = platform === "darwin" ? ["open"] as const
    : platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler"] as const
    : ["xdg-open"] as const;
  const opener = await hostProgram(command, process.env).catch((error: unknown) => {
    if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  });
  if (!opener) return;
  const child = spawn(opener.file, [...args, target], { detached: true, stdio: "ignore", env: opener.env });
  child.once("error", () => undefined);
  child.unref();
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
  let address: ServedAddress | undefined;
  let claim: Promise<Attached> | undefined;
  const stopping = new AbortController();
  const abort = () => stopping.abort();
  const home = assertDiffpanelStorageOwner(defaultDiffpanelHome());
  const daemon = await startReviewDaemon({
    home,
    linkPort: selectedPort,
    extraHosts: () => address?.hosts ?? [],
    // Under the lifetime lock, so the name is free again once `serve --stop` reports success.
    async onClose() {
      abort();
      // A failed or cancelled attach has taken its claim back itself.
      const attached = await claim?.catch(() => undefined);
      // DevFn takes the name back from an ended process, so a failed release does not fail the stop.
      await attached?.release().catch((error: unknown) => {
        process.stderr.write(`diffpanel: could not release ${attached.url}: ${String(error)}\n`);
      });
    },
  });
  const close = () => {
    abort();
    void daemon.close().catch((error: unknown) => {
      process.stderr.write(`diffpanel: ${String(error)}\n`);
      process.exitCode = 1;
    });
  };
  // SIGHUP is a closing terminal: without this, DevFn's own handler would end the process before the daemon closes.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.once(signal, close);
  try {
    // A daemon started in the background, as `diffpanel mcp` does, neither asks for the setup nor opens a browser.
    const interactive = process.stdout.isTTY === true;
    address = await attachPlainName(home, daemon, interactive, stopping.signal, (started) => { claim = started; });
    if (!stopping.signal.aborted) {
      process.stdout.write(`${address.url}\n`);
      if (address.reason) process.stderr.write(`diffpanel: ${address.reason}\n`);
      if (interactive) await openInBrowser(openFilePath(home));
    }
    await daemon.closed;
  } finally {
    for (const signal of signals) process.removeListener(signal, close);
  }
}
