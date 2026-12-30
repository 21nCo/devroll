import { createServer, type Server } from "node:http";
import { DAEMON_HOST, sendEmpty } from "@devroll/local-daemon";
import { matchRoute } from "./review-api.js";
import { sendPageRefusal } from "./web.js";

/**
 * Listens on the lasting address of posted links and sends each one on to the same page at `origin()`, the reviews'
 * address of this start. Any account can take the lasting port while the daemon is stopped, and what a page leaves in
 * a browser belongs to its address for good, so no review and no key is ever served or accepted here.
 */
export async function startSignpost(port: number, origin: string, hosts: () => readonly string[]): Promise<Server> {
  const server = createServer((request, response) => {
    const { method = "", url = "", headers } = request;
    const { port: own } = server.address() as { port: number };
    if (headers.host !== `${DAEMON_HOST}:${own}` && !hosts().includes(headers.host ?? "")) return sendPageRefusal(request, response, true);
    const [path = ""] = url.split("?", 1);
    // Read by a page that an earlier version served from this address.
    if (path.startsWith("/api/") || headers["service-worker"] !== undefined) return sendPageRefusal(request, response);
    const route = matchRoute(method, path);
    if (route.kind !== "found" || route.name !== "page") return sendPageRefusal(request, response);
    sendEmpty(response, 302, { location: `${origin}${url}`, "cache-control": "no-store" });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen({ host: DAEMON_HOST, port, exclusive: true }, resolve);
  });
  return server;
}
