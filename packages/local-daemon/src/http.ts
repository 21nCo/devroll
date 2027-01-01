import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";

/** Headers on every daemon response: nothing is cached, and nothing is sniffed as another type. */
const BASE_HEADERS: OutgoingHttpHeaders = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  vary: "Origin",
});

/** A request that ends with a daemon error response. */
export class DaemonHttpError<Code extends string = string> extends Error {
  readonly status: number;
  readonly code: Code;
  readonly headers: OutgoingHttpHeaders;

  constructor(status: number, code: Code, message: string, headers: OutgoingHttpHeaders = {}) {
    super(message);
    this.name = "DaemonHttpError";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export const unauthorized = () => new DaemonHttpError(401, "unauthorized", "A valid daemon token is required");
export const notFound = () => new DaemonHttpError(404, "not_found", "Not found");
export const invalidRequest = (message: string, status = 400) => new DaemonHttpError(status, "invalid_request", message);
export const payloadTooLarge = (message: string) =>
  new DaemonHttpError(413, "payload_too_large", message, { connection: "close" });

export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: OutgoingHttpHeaders = {},
): void {
  const data = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    ...BASE_HEADERS,
    ...headers,
    "content-type": "application/json; charset=utf-8",
    "content-length": data.byteLength,
  });
  response.end(data);
}

export function sendBytes(
  response: ServerResponse,
  mediaType: string,
  data: Uint8Array,
  headers: OutgoingHttpHeaders = {},
): void {
  response.writeHead(200, {
    ...BASE_HEADERS,
    ...headers,
    "content-type": mediaType,
    "content-length": data.byteLength,
    // Attachments are data, never a document that runs in the daemon's origin.
    "content-security-policy": "default-src 'none'; sandbox",
    "content-disposition": "attachment",
  });
  response.end(data);
}

export interface PageResponse {
  readonly body: string | Uint8Array;
  /** The full `Content-Type`, such as `text/html; charset=utf-8`. */
  readonly mediaType: string;
  /** The page's content security policy. A daemon that serves its own web app decides what the app may load. */
  readonly csp: string;
  readonly status?: number;
  readonly headers?: OutgoingHttpHeaders;
}

/** Sends a document or one of its assets to run in the daemon's origin, under the caller's content security policy. */
export function sendPage(response: ServerResponse, page: PageResponse): void {
  const data = typeof page.body === "string" ? Buffer.from(page.body) : page.body;
  response.writeHead(page.status ?? 200, {
    ...BASE_HEADERS,
    ...page.headers,
    "content-type": page.mediaType,
    "content-length": data.byteLength,
    "content-security-policy": page.csp,
  });
  response.end(data);
}

export function sendEmpty(response: ServerResponse, status: number, headers: OutgoingHttpHeaders = {}): void {
  response.writeHead(status, { ...BASE_HEADERS, ...headers });
  response.end();
}

/** How long a refused upgrade's peer gets to take the error response before its socket is destroyed. */
const REJECTED_UPGRADE_LINGER_MS = 1000;

/**
 * Answers a refused WebSocket upgrade on the raw socket with a JSON error, then destroys the socket once the
 * response is flushed (or after a short linger for a peer that does not read). An upgraded socket is outside the
 * HTTP server's connection tracking, so it must never depend on the peer closing its side.
 */
export function rejectUpgrade(socket: Duplex, status: number, body: unknown, headers: OutgoingHttpHeaders): void {
  const data = JSON.stringify(body);
  const lines = Object.entries({
    ...BASE_HEADERS,
    ...headers,
    connection: "close",
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
  }).map(([name, value]) => `${name}: ${String(value)}`);
  socket.on("error", () => socket.destroy());
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const linger = setTimeout(() => socket.destroy(), REJECTED_UPGRADE_LINGER_MS);
  socket.once("close", () => clearTimeout(linger));
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\n${lines.join("\r\n")}\r\n\r\n${data}`);
}

/** The lowercase media type of a request's `Content-Type`, without parameters. */
export function mediaType(request: IncomingMessage): string {
  return (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

/**
 * Reads a whole request body of at most `limit` bytes. A larger declared `Content-Length` is refused before
 * anything is read, and a body that grows past the limit stops being buffered; both are `payload_too_large`.
 */
export function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const tooLarge = () => payloadTooLarge(`The request body is larger than ${limit} bytes`);
  const declared = request.headers["content-length"];
  if (declared !== undefined && Number(declared) > limit) return Promise.reject(tooLarge());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onIncomplete);
      request.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > limit) {
        cleanup();
        chunks.length = 0;
        // Keep draining so that the client can finish sending and read the response; nothing is buffered.
        request.resume();
        reject(tooLarge());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    // The client went away mid-body: a client failure, not a daemon one.
    const onIncomplete = () => {
      cleanup();
      reject(invalidRequest("The request body was not received completely"));
    };
    const onClose = () => {
      if (!request.complete) onIncomplete();
    };
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onIncomplete);
    request.on("close", onClose);
  });
}

/** Decodes UTF-8 text, rejecting invalid byte sequences instead of replacing them. */
export function decodeUtf8(data: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw invalidRequest(`${label} is not valid UTF-8`);
  }
}
