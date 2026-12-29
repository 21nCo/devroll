import { DaemonHttpError, invalidRequest, sendEmpty, sendJson, type LocalDaemonInfo, type LocalRouteContext, type PageAccess } from "@devroll/local-daemon";
import type { SettingsStore } from "../host/settings.js";
import { linkOrigin, readJson, type AccessRoute } from "./review-api.js";

const ASK_LIMIT = 3;
const ASK_WINDOW_MS = 10 * 60_000;

/** The routes that let the owner's page in, and what the page is told once it holds the key. */
export function pageRoutes(access: PageAccess, settings: SettingsStore, openPage: () => void | Promise<void>) {
  /** When the page was opened on request. Any account can ask, so one count holds for all callers. */
  let asked: number[] = [];
  return async (route: AccessRoute, context: LocalRouteContext<LocalDaemonInfo>): Promise<void> => {
    const { request, response, headers, info, params } = context;
    switch (route) {
      case "open": return access.open(context);
      case "prove": return access.prove(context, params);
      case "ask": {
        const { path } = await readJson(request);
        // `diffpanel open` holds the key and opens the file itself.
        const opens = request.headers.authorization === undefined;
        if (opens) {
          asked = asked.filter((at) => Date.now() - at < ASK_WINDOW_MS);
          if (asked.length >= ASK_LIMIT) throw new DaemonHttpError(429, "open_limited", "Run `npx diffpanel open` in a terminal.");
          asked.push(Date.now());
        }
        await access.publish(typeof path === "string" ? path : undefined);
        if (opens) await openPage();
        return sendEmpty(response, 204, headers);
      }
      case "page-state": {
        const { appearance, page } = await settings.read();
        return sendJson(response, 200, { links: linkOrigin(info), pictures: access.picturePass, kept: { "diffpanel:appearance": appearance, ...page } }, headers);
      }
      case "keep": {
        const { name, value } = await readJson(request);
        if (typeof name !== "string" || typeof value !== "string") throw invalidRequest("Expected a name and a value");
        await settings.keepPage(name, value);
        return sendEmpty(response, 204, headers);
      }
    }
  };
}
