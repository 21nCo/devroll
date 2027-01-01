import type { IncomingMessage, ServerResponse } from "node:http";

/** The answer of the plugin's config route. It never holds the daemon's token. */
export interface PluginConfigResponse {
  /** `http://127.0.0.1:<port>`. */
  readonly daemonUrl: string;
  /** Where the canvas is open in a browser. */
  readonly canvasUrl: string;
}

export interface Refusal {
  readonly status: number;
  readonly error: string;
}

/**
 * Why a request may not read the config route, or `null` when it may: a `GET` from a page of the dev server itself.
 * The host the request names must be one of the dev server's own (so another name for this machine, as in DNS
 * rebinding, gets nothing), and a browser's `Sec-Fetch-Site` and `Origin` must agree that the page is same-origin.
 */
export function sameOriginRefusal(request: IncomingMessage, allowedOrigins: readonly string[], https: boolean): Refusal | null {
  if (request.method !== "GET") return { status: 405, error: "Only GET is allowed" };
  const forbidden: Refusal = { status: 403, error: "Only the dev server's own pages may read the Designplane config" };
  const site = request.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin") return forbidden;
  const authority = request.headers[":authority"] ?? request.headers.host;
  if (typeof authority !== "string" || !/^[^@/\\?#\s]+$/.test(authority)) return forbidden;
  // A tunnel may end TLS in front of a plain dev server: its https origin counts when it is one of the allowed ones.
  const origins = (https ? ["https"] : ["http", "https"]).map((scheme) => `${scheme}://${authority.toLowerCase()}`).filter((origin) => allowedOrigins.includes(origin));
  if (origins.length === 0) return forbidden;
  const sent = request.headers.origin;
  return sent === undefined || origins.includes(sent) ? null : forbidden;
}

function send(response: ServerResponse, status: number, type: string, text: string, headers: Readonly<Record<string, string>> = {}): void {
  response.writeHead(status, {
    ...headers,
    "content-type": `${type}; charset=utf-8`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  send(response, status, "application/json", JSON.stringify(body));
}

export function sendHtml(response: ServerResponse, status: number, html: string, headers?: Readonly<Record<string, string>>): void {
  send(response, status, "text/html", html, headers);
}
