import { errorFromResponse, type IterationTransport } from "./client.js";

export interface FetchTransportOptions {
  /** The daemon's origin, e.g. "http://127.0.0.1:4310". Empty for the page's own origin. */
  baseUrl: string;
  /** Where the iteration routes are mounted. */
  prefix?: string;
  /** Sent as a Bearer token when non-null; otherwise requests go same-origin with the page's cookies. */
  token: string | null;
  /** The host's event source: it owns the WebSocket and hands every parsed event to the listener. */
  events?: (listener: (event: unknown) => void) => () => void;
  /** Replaces the global `fetch`. */
  fetch?: typeof fetch;
}

/** The usual transport: `fetch` against the daemon, events from the host's socket. */
export function createFetchTransport(options: FetchTransportOptions): IterationTransport {
  const { token, prefix = "/iteration" } = options;
  const root = `${options.baseUrl.replace(/\/+$/, "")}${prefix}`;
  const send = (input: string, init: RequestInit): Promise<Response> => (options.fetch ?? fetch)(input, init);
  const headers = (extra: Record<string, string> = {}): Record<string, string> =>
    token === null ? extra : { ...extra, Authorization: `Bearer ${token}` };
  const objectUrls = new Map<string, Promise<string>>();

  return {
    request(path, init = {}) {
      const base: RequestInit = { method: init.method ?? "GET", signal: init.signal ?? null, credentials: token === null ? "same-origin" : "omit" };
      // A FormData body sets its own multipart content type, boundary included.
      if (init.form) return send(`${root}${path}`, { ...base, headers: headers(), body: init.form });
      if (init.json !== undefined) {
        return send(`${root}${path}`, { ...base, headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify(init.json) });
      }
      return send(`${root}${path}`, { ...base, headers: headers() });
    },
    subscribe: (listener) => options.events?.(listener) ?? (() => undefined),
    attachmentUrl(threadId, attachmentId) {
      const url = `${root}/threads/${encodeURIComponent(threadId)}/attachments/${encodeURIComponent(attachmentId)}`;
      if (token === null) return Promise.resolve(url);
      // An <img> cannot send the token, so the image is fetched once and handed over as an object URL.
      let pending = objectUrls.get(url);
      if (!pending) {
        pending = send(url, { headers: headers() }).then(async (response) => {
          if (!response.ok) throw await errorFromResponse(response);
          return URL.createObjectURL(await response.blob());
        });
        pending.catch(() => objectUrls.delete(url));
        objectUrls.set(url, pending);
      }
      return pending;
    },
  };
}
