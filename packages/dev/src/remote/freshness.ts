import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rmdir } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";

const LOOPBACK = "127.0.0.1";
export const FRESHNESS_STATUS_PATH = "/_devroll/freshness";
/** Set by the local proxy when nothing listens for a remote preview any more. */
export const PREVIEW_STOPPED_HEADER = "x-devroll-preview-stopped";
const POLL_MS = 2_000;
const HEARTBEAT_EXPIRY_MS = 6_000;
const MAX_TIMER_MS = 2_147_483_647;

export interface FreshnessTarget {
  port: number;
  generation: number;
}

export type FreshnessFailure = "disconnected" | "copy-failed" | "installing" | "restarting" | "expired";
export type FreshnessStatus =
  | { state: "ready"; expiresAt?: number }
  | { state: "pending" | "committing" | FreshnessFailure };

export interface FreshnessGateOptions {
  /** Serve Caddy over a per-invocation socket in addition to the diagnostic port. */
  privateSocket?: boolean;
  /** Maximum wait for acknowledgement of a multi-file commit (default 2 seconds). */
  commitTimeoutMs?: number;
  /** Maximum new requests held during that commit (default 32). */
  maxQueuedRequests?: number;
  /** Maximum UTF-8 HTML document size before injection (default 2 MiB). */
  maxHtmlBytes?: number;
}

export interface FreshnessGate {
  readonly host: typeof LOOPBACK;
  readonly port: number;
  readonly socketPath?: string;
  /** Stage the private forward and source generation. Publish with setState({ state: "ready" }). */
  setTarget(target: FreshnessTarget): void;
  setState(status: FreshnessStatus): boolean | void;
  close(): Promise<void>;
}

const FAILURE_TEXT: Record<FreshnessFailure, string> = {
  disconnected: "The remote preview connection is unavailable.",
  "copy-failed": "The remote preview could not confirm the source copy.",
  installing: "The remote preview is installing dependencies.",
  restarting: "The remote preview is restarting.",
  expired: "The remote preview has expired.",
};

const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade",
]);

function messageHeaders(headers: http.IncomingHttpHeaders, direction: "request" | "response", upgrade = false): http.OutgoingHttpHeaders {
  const hop = new Set(String(headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim()));
  const withheld = direction === "request" ? ["cookie", "cookie2", "authorization"] : ["set-cookie", "set-cookie2"];
  const result: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_HEADERS.has(name) && !hop.has(name) && !withheld.includes(name)) result[name] = value;
  }
  if (upgrade) {
    result.connection = "Upgrade";
    result.upgrade = "websocket";
  }
  return result;
}

// The executable text is identical on every page. The only page-specific value is a generated epoch attribute.
const BROWSER_CLIENT = String.raw`(() => {
  const epoch = document.currentScript.getAttribute("data-devroll-epoch");
  const endpoint = new URL(${JSON.stringify(FRESHNESS_STATUS_PATH)}, location.origin);
  const expiry = ${HEARTBEAT_EXPIRY_MS};
  let lastVerified = Date.now();
  let stale = !epoch;
  let reloading = false;
  let probe;
  let notice;
  let leaseTimer;

  function showStale(stopped) {
    stale = true;
    if (!document.body) return;
    const text = stopped === true ? "Preview stopped on this computer. Run devroll ps in its folder to see how to start it again."
      : "Connection to the other machine lost. Trying again.";
    if (notice && notice.isConnected) {
      if (typeof stopped === "boolean" && notice.textContent !== text) notice.textContent = text;
      return;
    }
    notice = document.createElement("div");
    notice.setAttribute("role", "status");
    notice.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:12px;background:white;color:black;font:16px system-ui";
    notice.textContent = text;
    document.body.appendChild(notice);
  }

  function armExpiry() {
    clearTimeout(leaseTimer);
    leaseTimer = setTimeout(showStale, Math.max(0, expiry - (Date.now() - lastVerified)));
  }

  async function poll() {
    if (reloading) return;
    const started = Date.now();
    if (stale || started < lastVerified || started - lastVerified >= expiry) showStale();
    if (probe) {
      if (started >= probe.started && started - probe.started < expiry) return;
      probe.controller.abort();
    }
    const current = { started, controller: new AbortController() };
    probe = current;
    try {
      const response = await fetch(endpoint, {
        cache: "no-store", credentials: "omit", redirect: "error", signal: current.controller.signal,
      });
      if (probe !== current) return;
      if (response.status === 503) { showStale(response.headers.has(${JSON.stringify(PREVIEW_STOPPED_HEADER)})); return; }
      if (!response.ok) return;
      const status = await response.json();
      if (probe !== current) return;
      const now = Date.now();
      if (now < started || now - started >= expiry) { showStale(); return; }
      if (!status || !["ready", "pending", "committing"].includes(status.state) ||
          !Number.isSafeInteger(status.generation) || typeof status.epoch !== "string" || !status.epoch) return;
      if (now - lastVerified >= expiry) showStale();
      lastVerified = started;
      armExpiry();
      if (status.epoch !== epoch) showStale();
      if (stale && status.state === "ready") {
        reloading = true;
        location.reload();
      }
    } catch {
      // Polling continues if the local route disappears or the request is interrupted.
    } finally {
      if (probe === current) probe = undefined;
    }
  }

  document.addEventListener("DOMContentLoaded", () => { if (stale) showStale(); });
  document.addEventListener("visibilitychange", poll);
  window.addEventListener("pageshow", poll);
  armExpiry();
  setInterval(poll, ${POLL_MS});
  void poll();
})();`;

function scriptTag(epoch: string): string {
  return `<script data-devroll-epoch="${epoch}">${BROWSER_CLIENT}</script>`;
}

const ORIGINAL_HTML_HEADERS = [
  "accept-ranges", "content-digest", "content-encoding", "content-length", "content-md5",
  "digest", "etag", "expires", "last-modified", "repr-digest",
];

function htmlHeaders(headers: http.OutgoingHttpHeaders, contentType: string): http.OutgoingHttpHeaders {
  for (const name of ORIGINAL_HTML_HEADERS) delete headers[name];
  return { ...headers, ...NO_STORE, "content-type": contentType };
}

// Match only a document's opening tags. Insert before the app's content, outside its scripts, templates and comments.
const HTML_OPENING = /^(?:\uFEFF)?[\t\n\f\r ]*(?:<!doctype[\t\n\f\r ]+html[\t\n\f\r ]*>[\t\n\f\r ]*)?(?:<html(?=[\t\n\f\r >])(?:[^"'<>]|"[^"]*"|'[^']*')*>[\t\n\f\r ]*)?(?:<head(?=[\t\n\f\r >])(?:[^"'<>]|"[^"]*"|'[^']*')*>)?/i;

function injectHtml(chunks: Buffer[], epoch: string): string | undefined {
  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    return undefined;
  }
  // Refuse meta-delivered policy as well as HTTP CSP. Attribute names cannot encode HTML character references.
  if (/<meta(?=[\t\n\f\r />])/i.test(html) && /\bhttp-equiv[\t\n\f\r ]*=/i.test(html)) return undefined;
  const end = HTML_OPENING.exec(html)?.[0].length ?? 0;
  // A doctype after an unusual prefix requires HTML parsing to preserve its document mode.
  if (/<!doctype[\t\n\f\r ]/i.test(html.slice(end))) return undefined;
  return html.slice(0, end) + scriptTag(epoch) + html.slice(end);
}

function unavailable(response: http.ServerResponse, failure: FreshnessFailure): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(503, { ...NO_STORE, "content-type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><title>Remote preview unavailable</title><p>${FAILURE_TEXT[failure]}</p>${scriptTag("")}`);
}

function refuseHtml(response: http.ServerResponse): void {
  response.writeHead(503, { ...NO_STORE, "content-type": "text/plain; charset=utf-8" });
  response.end("This remote preview cannot add its freshness notice to the upstream HTML. Run the project locally.");
}

function upgradeHead(code: number, headers: http.OutgoingHttpHeaders): string {
  const lines = [`HTTP/1.1 ${code} ${http.STATUS_CODES[code] ?? ""}`];
  for (const [name, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) lines.push(`${name}: ${item}`);
    }
  }
  return lines.join("\r\n") + "\r\n\r\n";
}

function rejectUpgrade(socket: Duplex, code: number): void {
  socket.end(upgradeHead(code, { ...NO_STORE, "content-length": "0", connection: "close" }), () => socket.destroy());
}

function sameOriginUpgrade(request: http.IncomingMessage): boolean {
  const { origin, host } = request.headers;
  if (origin === undefined) return true; // Non-browser clients need no Origin header.
  const scheme = request.headers["x-forwarded-proto"] ?? "http";
  if (!host || (scheme !== "http" && scheme !== "https")) return false;
  try {
    return origin === new URL(`${scheme}://${host}`).origin;
  } catch {
    return false;
  }
}

interface QueuedRequest {
  run(target: FreshnessTarget): void;
  fail(reason: FreshnessFailure): void;
  release(): void;
}

export async function createFreshnessGate(options: FreshnessGateOptions = {}): Promise<FreshnessGate> {
  const { commitTimeoutMs = 2_000, maxQueuedRequests = 32, maxHtmlBytes = 2 * 1024 * 1024 } = options;
  for (const limit of [commitTimeoutMs, maxQueuedRequests, maxHtmlBytes]) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TIMER_MS) throw new RangeError("Invalid freshness gate limit.");
  }

  const queue = new Set<QueuedRequest>();
  const active = new Set<(reason: FreshnessFailure) => void>();
  const sockets = new Set<Socket>();
  let staged: FreshnessTarget | undefined;
  let published: FreshnessTarget | undefined;
  let state: FreshnessStatus["state"] = "disconnected";
  let epoch = randomUUID();
  let expiry: number | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;
  let commitTimer: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;

  function clearCommitTimer(): void {
    clearTimeout(commitTimer);
    commitTimer = undefined;
  }

  function invalidate(reason: FreshnessFailure): void {
    if (published) epoch = randomUUID();
    state = reason;
    published = undefined;
    staged = undefined;
    clearCommitTimer();
    for (const cancel of active) {
      active.delete(cancel);
      cancel(reason);
    }
    for (const item of queue) {
      item.release();
      item.fail(reason);
    }
  }

  function checkExpiry(): boolean {
    if (expiry !== undefined && Date.now() >= expiry && state !== "expired") invalidate("expired");
    return state === "expired";
  }

  function scheduleExpiry(): void {
    clearTimeout(expiryTimer);
    if (expiry === undefined || checkExpiry()) return;
    expiryTimer = setTimeout(scheduleExpiry, Math.min(expiry - Date.now(), MAX_TIMER_MS));
    expiryTimer.unref();
  }

  function dispatch(stream: http.ServerResponse | Duplex, run: QueuedRequest["run"], fail: QueuedRequest["fail"]): void {
    checkExpiry();
    if (!published) {
      fail(isFailure(state) ? state : "disconnected");
      return;
    }
    if (state !== "committing") {
      run(published);
      return;
    }
    if (queue.size >= maxQueuedRequests) {
      invalidate("copy-failed");
      fail("copy-failed");
      return;
    }
    const item: QueuedRequest = {
      run,
      fail,
      release() {
        queue.delete(item);
        stream.removeListener("close", item.release);
      },
    };
    queue.add(item);
    stream.once("close", item.release);
  }

  function relayHttp(request: http.IncomingMessage, response: http.ServerResponse, target: FreshnessTarget): void {
    const pageEpoch = epoch;
    const destination = request.headers["sec-fetch-dest"];
    const navigation = /^(document|iframe|frame)$/.test(String(destination ?? ""));
    const inject = navigation || destination === undefined;
    const requestHeaders = messageHeaders(request.headers, "request");
    if (requestHeaders["content-length"] === undefined &&
        (request.headers["transfer-encoding"] !== undefined || request.headers["content-length"] !== undefined)) {
      requestHeaders["transfer-encoding"] = "chunked";
    }
    if (inject && (request.method === "GET" || request.method === "HEAD")) {
      requestHeaders["accept-encoding"] = "identity";
      for (const header of ["if-none-match", "if-modified-since", "if-range", "range"]) {
        delete requestHeaders[header];
      }
    }
    const upstream = http.request({
      host: LOOPBACK, port: target.port, agent: false,
      method: request.method, path: request.url, headers: requestHeaders,
    });
    const cancel = (reason: FreshnessFailure) => {
      request.unpipe(upstream).resume();
      upstream.destroy();
      unavailable(response, reason);
    };
    const lost = () => { if (active.has(cancel)) invalidate("disconnected"); };
    active.add(cancel);
    response.once("close", () => {
      active.delete(cancel);
      upstream.destroy();
    });
    upstream.on("error", lost);
    upstream.on("upgrade", (_reply, socket) => { socket.destroy(); lost(); });
    upstream.on("response", (reply) => {
      const finish = () => {
        if (!active.delete(cancel)) return;
        request.unpipe(upstream).resume();
        upstream.destroy();
        refuseHtml(response);
      };
      reply.on("error", lost);
      reply.once("close", () => { if (!reply.complete) lost(); });
      checkExpiry();
      if (!active.has(cancel)) { reply.destroy(); return; }

      const code = reply.statusCode ?? 502;
      const headers = messageHeaders(reply.headers, "response");
      const type = reply.headers["content-type"] ?? "";
      const mime = type.split(";", 1)[0].trim().toLowerCase();
      const redirect = code >= 300 && code < 400 && code !== 304 && reply.headers.location !== undefined;
      const attachment = /^\s*attachment\s*(?:;|$)/i.test(reply.headers["content-disposition"] ?? "");
      const html = mime === "text/html" || mime === "application/xhtml+xml";
      const noBody = code === 204 || code === 205;
      if (!inject || redirect || attachment || noBody || (!html && !(navigation && !type))) {
        response.writeHead(code, headers);
        reply.pipe(response);
        return;
      }

      const charset = /;\s*charset\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(type);
      const encoding = (reply.headers["content-encoding"] ?? "identity").trim().toLowerCase();
      if (mime !== "text/html" || encoding !== "identity" || "content-security-policy" in reply.headers ||
          code === 206 || code === 304 || "content-range" in reply.headers ||
          (charset && !/^(utf-8|utf8|us-ascii)$/i.test(charset[1] ?? charset[2]))) {
        finish();
        return;
      }
      const responseType = "text/html; charset=utf-8";
      if (request.method === "HEAD") {
        response.writeHead(code, htmlHeaders(headers, responseType));
        reply.resume().once("end", () => response.end());
        return;
      }
      if (Number(reply.headers["content-length"]) > maxHtmlBytes) { finish(); return; }
      const chunks: Buffer[] = [];
      let bytes = 0;
      reply.on("data", (chunk: Buffer) => {
        if (!active.has(cancel)) return;
        bytes += chunk.length;
        if (bytes > maxHtmlBytes) finish();
        else chunks.push(chunk);
      });
      reply.once("end", () => {
        checkExpiry();
        if (!active.has(cancel)) return;
        const html = injectHtml(chunks, pageEpoch);
        if (html === undefined) { finish(); return; }
        response.writeHead(code, htmlHeaders(headers, responseType));
        response.end(html);
      });
    });
    request.pipe(upstream);
  }

  function relayUpgrade(request: http.IncomingMessage, client: Duplex, clientHead: Buffer, target: FreshnessTarget): void {
    const upstream = http.request({
      host: LOOPBACK, port: target.port, agent: false,
      method: "GET", path: request.url, headers: messageHeaders(request.headers, "request", true),
    });
    let peer: Duplex | undefined;
    let sendingResponse = false;
    const cancel = () => {
      upstream.destroy();
      peer?.destroy();
      if (sendingResponse) client.destroy();
      else rejectUpgrade(client, 503);
    };
    const lost = () => { if (active.has(cancel)) invalidate("disconnected"); };
    active.add(cancel);
    client.once("close", () => {
      active.delete(cancel);
      upstream.destroy();
      peer?.destroy();
    });
    upstream.on("error", lost);
    upstream.once("upgrade", (reply, socket, upstreamHead) => {
      socket.on("error", () => socket.destroy());
      checkExpiry();
      if (!active.has(cancel)) { socket.destroy(); return; }
      if (reply.headers.upgrade?.toLowerCase() !== "websocket") { socket.destroy(); lost(); return; }
      peer = socket;
      sendingResponse = true;
      peer.once("close", () => client.destroy());
      client.write(upgradeHead(101, messageHeaders(reply.headers, "response", true)));
      if (upstreamHead.length) client.write(upstreamHead);
      if (clientHead.length) peer.write(clientHead);
      peer.pipe(client).pipe(peer);
    });
    upstream.once("response", (reply) => {
      reply.on("error", lost);
      reply.once("close", () => { if (!reply.complete) lost(); });
      checkExpiry();
      if (!active.has(cancel)) { reply.destroy(); return; }
      sendingResponse = true;
      client.write(upgradeHead(reply.statusCode ?? 502, { ...messageHeaders(reply.headers, "response"), connection: "close" }));
      client.once("finish", () => client.destroy());
      reply.pipe(client);
    });
    upstream.end();
  }

  function handleRequest(request: http.IncomingMessage, response: http.ServerResponse) {
    request.on("error", () => response.destroy());
    response.on("error", () => response.destroy());
    const path = request.url?.split("?", 1)[0];
    if (!path?.startsWith("/") || path.startsWith("//")) {
      request.resume();
      response.writeHead(400, NO_STORE).end();
      return;
    }
    if (path === FRESHNESS_STATUS_PATH) {
      request.resume();
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { ...NO_STORE, allow: "GET, HEAD" }).end();
        return;
      }
      checkExpiry();
      const body = published ? { state, generation: published.generation, epoch } : { state: "stale", reason: state };
      response.writeHead(published ? 200 : 503, { ...NO_STORE, "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(body));
      return;
    }
    dispatch(response, (target) => relayHttp(request, response, target), (failure) => {
      request.resume();
      unavailable(response, failure);
    });
  }

  function handleUpgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer) {
    socket.pause();
    socket.on("error", () => socket.destroy());
    const path = request.url?.split("?", 1)[0];
    if (!path?.startsWith("/") || path.startsWith("//") || path === FRESHNESS_STATUS_PATH ||
        request.method !== "GET" || request.headers.upgrade?.toLowerCase() !== "websocket" ||
        request.headers["transfer-encoding"] !== undefined ||
        (request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0")) {
      rejectUpgrade(socket, 400);
      return;
    }
    if (!sameOriginUpgrade(request)) { rejectUpgrade(socket, 403); return; }
    dispatch(socket, (target) => relayUpgrade(request, socket, head, target), () => rejectUpgrade(socket, 503));
  }

  function makeServer() {
    const server = http.createServer(handleRequest);
    server.on("upgrade", handleUpgrade);
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    return server;
  }

  let socketDir: string | undefined;
  if (options.privateSocket) {
    const uid = process.getuid?.();
    const parent = `/tmp/devroll-gates-${uid}`;
    await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const info = await lstat(parent);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) {
      throw new Error("The local preview socket directory is not private.");
    }
    socketDir = await mkdtemp(path.join(parent, "gate-"));
  }
  const socketPath = socketDir && path.join(socketDir, "http.sock");
  const server = makeServer();
  const socketServer = socketPath ? makeServer() : undefined;
  const listen = (server: http.Server, start: (ready: () => void) => void) => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    start(() => { server.off("error", reject); resolve(); });
  });
  async function closeListeners() {
    await Promise.all([server, ...(socketServer ? [socketServer] : [])].map((listener) =>
      new Promise<void>((resolve) => listener.close(() => resolve()))));
    if (socketDir) await rmdir(socketDir).catch(() => {});
  }
  try {
    await listen(server, (ready) => server.listen(0, LOOPBACK, ready));
    if (socketServer && socketPath) await listen(socketServer, (ready) => socketServer.listen(socketPath, ready));
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    await closeListeners();
    throw error;
  }

  const port = (server.address() as AddressInfo).port;
  return {
    host: LOOPBACK,
    port,
    socketPath,
    setTarget(target) {
      if (closing) return;
      checkExpiry();
      if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535 || target.port === port ||
          !Number.isSafeInteger(target.generation) || target.generation < 0) throw new RangeError("Invalid private freshness target.");
      if (published && target.port !== published.port) invalidate("disconnected");
      staged = { port: target.port, generation: target.generation };
    },
    setState(status) {
      if (closing) return false;
      if (status.state === "ready") {
        const nextExpiry = status.expiresAt ?? expiry;
        if (nextExpiry !== undefined && (!Number.isSafeInteger(nextExpiry) || nextExpiry < 0)) {
          throw new RangeError("Invalid freshness expiry.");
        }
        if (nextExpiry !== undefined && Date.now() >= nextExpiry) {
          invalidate("expired");
          return false;
        }
        if (!staged) throw new Error("Stage a verified private freshness target before publishing readiness.");
        expiry = nextExpiry;
        published = staged;
        state = "ready";
        scheduleExpiry();
        if (checkExpiry()) return false;
        clearCommitTimer();
        for (const item of queue) {
          item.release();
          item.run(published);
        }
        return true;
      }
      if (checkExpiry()) return;
      if (isFailure(status.state)) { invalidate(status.state); return; }
      if (published && state !== "committing") {
        state = status.state;
        if (state === "committing") {
          commitTimer = setTimeout(() => invalidate("copy-failed"), commitTimeoutMs);
          commitTimer.unref();
        }
      }
    },
    close() {
      if (!closing) {
        closing = closeListeners();
        clearTimeout(expiryTimer);
        invalidate(state === "expired" ? state : "disconnected");
        for (const socket of sockets) socket.destroy();
      }
      return closing;
    },
  };
}

function isFailure(state: FreshnessStatus["state"]): state is FreshnessFailure {
  return Object.hasOwn(FAILURE_TEXT, state);
}
