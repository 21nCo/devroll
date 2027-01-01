import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { addressedToDaemon, authorize, authorizePreflight, DAEMON_HOST, isPreflight, OriginAllowList } from "./access.js";
import { daemonFile, type DaemonFileOwner } from "./daemon-file.js";
import { DaemonHttpError, notFound, rejectUpgrade, sendEmpty, sendJson } from "./http.js";

const HTTP_SHUTDOWN_GRACE_MS = 2000;

export interface LocalDaemonInfo {
  readonly host: typeof DAEMON_HOST;
  readonly port: number;
  readonly token: string;
  readonly pid: number;
  readonly startedAt: string;
}

export interface RunningLocalDaemon<Info extends LocalDaemonInfo> {
  readonly info: Info;
  readonly url: string;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export type RouteMatch<Route> =
  | { readonly kind: "found"; readonly name: Route; readonly params: Readonly<Record<string, string>> }
  | { readonly kind: "method_not_allowed"; readonly allow: readonly string[] }
  | { readonly kind: "not_found" };

export interface LocalRouteContext<Info extends LocalDaemonInfo> {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  readonly headers: OutgoingHttpHeaders;
  readonly info: Info;
  readonly origins: OriginAllowList;
  /** True once daemon.json has been fully published. */
  readonly ready: () => boolean;
  readonly shutdown: () => void;
}

export interface StartLocalDaemonOptions<Route, Info extends LocalDaemonInfo> {
  readonly name: string;
  /** Existing private directory for daemon.json. Give each independent daemon its own directory. */
  readonly dataDirectory: string;
  /** Defaults to a free port. A requested port is used as-is. */
  readonly port?: number;
  /** Adds product metadata to the daemon info. The listener supplies the address, token and process fields. No route is ready before it answers. */
  readonly describe: (info: LocalDaemonInfo) => Info | Promise<Info>;
  readonly routes: {
    match(method: string, pathname: string): RouteMatch<Route>;
    handle(route: Route, context: LocalRouteContext<Info>): Promise<void> | void;
  };
  /** Reads the credential using the product's HTTP authorization format. */
  readonly readToken: (request: IncomingMessage) => string | null;
  /** Refuses service-worker script requests on an accepted Host before checking credentials or routes. */
  readonly refuseServiceWorker?: (request: IncomingMessage, response: ServerResponse) => void;
  readonly upgrade?: {
    readToken(request: IncomingMessage): string | null;
    accept(request: IncomingMessage, url: URL, socket: Duplex, head: Buffer): boolean;
    close(): Promise<void>;
  };
  /**
   * Adds the daemon's own origin to the allow-list once the port is known, for a daemon that serves its own web
   * app: a same-origin WebSocket and a same-origin POST still send `Origin`.
   */
  readonly allowOwnOrigin?: boolean;
  readonly schemaVersion?: number;
  /**
   * Exact `Host` values to accept besides `127.0.0.1:<port>`, each with its own `https://` origin. Read on every
   * request, because a proxy's name is known only once the daemon listens. None when left out.
   */
  readonly extraHosts?: () => readonly string[];
  readonly forbiddenOriginMessage?: string;
  readonly mapError?: (error: unknown) => DaemonHttpError | null;
  readonly onError?: (error: unknown) => void;
  /** Once startup begins under the lock, releases caller resources after server and file cleanup. */
  readonly onClose?: () => Promise<void>;
}

const shuttingDown = () => new DaemonHttpError(503, "internal", "The daemon is shutting down", { connection: "close" });

function ignoreReporterFailure(): void {
  // A reporter's own failure has nowhere further to go.
}

/** The URL of an origin-form request target. */
function requestUrl(request: IncomingMessage): URL | null {
  const target = request.url ?? "";
  if (!target.startsWith("/") || target.startsWith("//")) return null;
  try {
    return new URL(target, `http://${DAEMON_HOST}`);
  } catch {
    return null;
  }
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: DAEMON_HOST, port, exclusive: true }, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** Starts the listener and publishes daemon.json under an exclusive lock held by the caller. */
export async function startOwnedLocalDaemon<Route, Info extends LocalDaemonInfo>(
  options: StartLocalDaemonOptions<Route, Info>,
  fileOwner: DaemonFileOwner,
): Promise<RunningLocalDaemon<Info>> {
  const { name, routes, upgrade } = options;
  const file = daemonFile(options.dataDirectory, fileOwner);
  const token = randomBytes(32).toString("hex");
  const origins = new OriginAllowList();
  const policy = {
    port: 0, token, origins, extraHosts: options.extraHosts?.bind(options), forbiddenOriginMessage: options.forbiddenOriginMessage,
  };
  const upgrades = new Set<Duplex>();
  let info: Info | undefined;
  let ready = false;
  let closing: Promise<void> | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });

  const reporter = options.onError ?? ((error: unknown) => {
    process.stderr.write(`${name} daemon: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  });
  const onError = (error: unknown): void => {
    try {
      const result: unknown = reporter(error);
      if ((typeof result === "object" && result !== null) || typeof result === "function") {
        Promise.resolve(result).then(undefined, ignoreReporterFailure);
      }
    } catch {
      // Reporting must not interrupt a response or cleanup.
    }
  };

  const errorBody = ({ code, message }: DaemonHttpError) => ({
    schemaVersion: options.schemaVersion ?? 1,
    error: { code, message: message.slice(0, 2000) },
  });

  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    let cors: OutgoingHttpHeaders = {};
    try {
      if (options.refuseServiceWorker && request.headers["service-worker"] !== undefined && addressedToDaemon(request.headers, policy)) {
        return options.refuseServiceWorker(request, response);
      }
      if (isPreflight(request.method, request.headers)) {
        const decision = authorizePreflight(request.headers, policy);
        if (!decision.allowed) throw decision.error;
        sendEmpty(response, 204, decision.headers);
        return;
      }
      const decision = authorize(request.headers, options.readToken(request), policy);
      cors = decision.headers;
      if (!decision.allowed) throw decision.error;
      if (closing) throw shuttingDown();
      const url = requestUrl(request);
      if (!url) throw notFound();
      const route = routes.match(request.method ?? "", url.pathname);
      if (route.kind === "not_found") throw notFound();
      if (route.kind === "method_not_allowed") {
        throw new DaemonHttpError(405, "invalid_request", "Method not allowed", { allow: route.allow.join(", ") });
      }
      await routes.handle(route.name, {
        request, response, url, params: route.params, headers: cors, info: info!, origins,
        ready: () => ready,
        shutdown: () => {
          if (ready) void close().catch(onError);
        },
      });
    } catch (error) {
      const mapped = error instanceof DaemonHttpError ? error : options.mapError?.(error);
      if (!mapped) onError(error);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const failure = mapped ?? new DaemonHttpError(500, "internal", "Internal error");
      sendJson(response, failure.status, errorBody(failure), { ...cors, ...failure.headers });
    }
  };

  const server = createServer((request, response) => void handleRequest(request, response));
  server.on("upgrade", (request, socket, head) => {
    upgrades.add(socket);
    socket.once("close", () => upgrades.delete(socket));
    const decision = authorize(request.headers, upgrade ? upgrade.readToken(request) : options.readToken(request), policy);
    const refuse = (error: DaemonHttpError) => rejectUpgrade(socket, error.status, errorBody(error), decision.headers);
    if (!decision.allowed) return refuse(decision.error);
    if (closing) return refuse(shuttingDown());
    const url = requestUrl(request);
    if (!url || !upgrade?.accept(request, url, socket, head)) refuse(notFound());
  });

  async function closeUpgrades(): Promise<void> {
    try {
      await upgrade?.close();
    } finally {
      // Upgrades are outside the HTTP server's connection tracking.
      for (const socket of upgrades) socket.destroy();
    }
  }

  async function shutdown(): Promise<void> {
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    const force = setTimeout(() => server.closeAllConnections(), HTTP_SHUTDOWN_GRACE_MS);
    try {
      try {
        await closeUpgrades();
      } finally {
        await serverClosed;
        await file.remove(token);
      }
    } finally {
      clearTimeout(force);
      try {
        await options.onClose?.();
      } finally {
        resolveClosed();
      }
    }
  }

  function close(): Promise<void> {
    closing ??= Promise.resolve().then(shutdown);
    return closing;
  }

  let publishing = false;
  try {
    await listen(server, options.port ?? 0);
    server.on("error", onError);
    policy.port = (server.address() as AddressInfo).port;
    if (options.allowOwnOrigin) origins.add([`http://${DAEMON_HOST}:${policy.port}`]);
    const baseInfo = { host: DAEMON_HOST, port: policy.port, token, pid: process.pid, startedAt: new Date().toISOString() } as const;
    info = { ...(await options.describe(baseInfo)), ...baseInfo };
    publishing = true;
    await file.publish(info);
    ready = true;
    return { info, url: `http://${DAEMON_HOST}:${info.port}`, closed, close };
  } catch (error) {
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    try {
      try {
        await closeUpgrades();
      } finally {
        await serverClosed;
        // Publication may fail after the file becomes visible. Remove only this start's record.
        if (publishing) await file.remove(token);
      }
    } catch (cleanupError) {
      onError(cleanupError);
    } finally {
      await options.onClose?.();
    }
    throw error;
  }
}
