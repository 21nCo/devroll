import { createServer, type Server } from "node:http";
import { DAEMON_HOST, sendEmpty, sendJson } from "@devroll/local-daemon";
import { matchRoute } from "./review-api.js";

/**
 * Listens on the lasting address of posted links and sends each one on to the same page at `origin()`, the reviews'
 * address of this start. Any account can take the lasting port while the daemon is stopped, and what a page leaves in
 * a browser belongs to its address for good, so no review and no key is ever served or accepted here.
 */
export async function startSignpost(port: number, origin: string, hosts: () => readonly string[]): Promise<Server> {
  const server = createServer(({ method = "", url = "", headers }, response) => {
    const { port: own } = server.address() as { port: number };
    // Another program may have left a script in the browser for this address. When the browser asks for its file, a 404
    // alone does not remove it in Chromium; clearing what the browser keeps for this address does.
    const left = headers["service-worker"] !== undefined;
    const refuse = (status: number, code: string, message: string) =>
      sendJson(response, status, { schemaVersion: 1, error: { code, message } }, { "cache-control": "no-store", ...(left && { "clear-site-data": '"storage"' }) });
    if (headers.host !== `${DAEMON_HOST}:${own}` && !hosts().includes(headers.host ?? "")) return refuse(403, "forbidden_origin", "Not an address of Diffpanel");
    const [path = ""] = url.split("?", 1);
    // Read by a page that an earlier version served from this address.
    if (path.startsWith("/api/")) return refuse(410, "moved", "Diffpanel was updated. Reload this page.");
    const route = matchRoute(method, path);
    if (route.kind !== "found" || route.name !== "page" || left) return refuse(404, "not_found", "Not found");
    sendEmpty(response, 302, { location: `${origin}${url}`, "cache-control": "no-store" });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen({ host: DAEMON_HOST, port, exclusive: true }, resolve);
  });
  return server;
}
