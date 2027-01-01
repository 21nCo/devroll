import type { AddressInfo } from "node:net";
import type { ViteDevServer } from "vite";

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** The origin of an http(s) URL without user info; `null` for anything else. */
export function httpOrigin(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password ? parsed.origin : null;
}

/** Checks the plugin's `origins` option: each entry must be a bare origin such as `http://localhost:5173`. */
export function checkOrigins(origins: readonly string[]): string[] {
  for (const origin of origins) {
    if (typeof origin !== "string" || httpOrigin(origin) !== origin) {
      throw new TypeError(`designplane(): ${JSON.stringify(origin)} is not an http(s) origin such as http://localhost:5173`);
    }
  }
  return [...origins];
}

/** `origin` and, for a loopback origin, the same port under every loopback host name. */
export function withLoopbackNames(origin: string): string[] {
  const url = new URL(origin);
  if (!LOOPBACK_HOSTS.includes(url.hostname)) return [origin];
  return LOOPBACK_HOSTS.map((host) => `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`);
}

/** The origin the dev server listens on, from its socket, for when Vite has not resolved its URLs yet. */
function listeningOrigin(server: ViteDevServer): string | null {
  const address = server.httpServer?.address() as AddressInfo | string | null | undefined;
  if (!address || typeof address === "string") return null;
  return `${server.config.server.https ? "https" : "http"}://localhost:${address.port}`;
}

export interface DevServerOrigins {
  /** Every origin the dev server's pages may have, sorted, loopback names included. */
  readonly origins: string[];
  /** The origin a tile is loaded from: Vite's first local URL, else `server.origin`, else the listening port. */
  readonly devServerOrigin: string | null;
  /** The path the dev server serves from: Vite's `base` when it is a path of this server, else `/`. */
  readonly devServerBase: string;
}

/** Vite's `base` as a path of the dev server (`/`, `/app/`); `/` for a base that is not one, such as a full URL. */
export function devServerBase(base: string): string {
  return /^\/(?!\/)[^\\?#\s]*$/.test(base) ? base : "/";
}

/**
 * A dev server as it is now: its origins (the URLs Vite prints, `server.origin`, the listening port and `extra`) and
 * the base path it serves from.
 */
export function devServerOrigins(server: ViteDevServer, extra: readonly string[]): DevServerOrigins {
  const printed = [...(server.resolvedUrls?.local ?? []), ...(server.resolvedUrls?.network ?? [])];
  const configured = server.config.server.origin ?? "";
  const known = [...printed, configured, listeningOrigin(server) ?? "", ...extra]
    .map(httpOrigin).filter((origin): origin is string => origin !== null);
  const origins = [...new Set(known.flatMap(withLoopbackNames))].sort();
  return { origins, devServerOrigin: known[0] ?? null, devServerBase: devServerBase(server.config.base) };
}
