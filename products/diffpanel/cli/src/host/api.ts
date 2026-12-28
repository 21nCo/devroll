import {
  DaemonHttpError, invalidRequest, sendJson, readBody, decodeUtf8, mediaType,
  type LocalDaemonInfo, type LocalRouteContext,
} from "@devroll/local-daemon";
import type { HttpMethod } from "@superfunctions/http";
import { editorIds } from "diffpanel";
import type { LinearOptions } from "../basis/linear-basis.js";
import type { HostScanner } from "./editors.js";
import { isGitUnavailable, repositoryKey, reportRepositories } from "./repositories.js";
import { isAppearance, isAutoArchiveDays, resolveEditor, SettingsError, type HostSettings, type SettingsStore } from "./settings.js";

export interface HostServices {
  scanner: HostScanner;
  settings: SettingsStore;
  /** Repository roots Diffpanel has captured runs from. */
  capturedRoots: () => Promise<string[]>;
  /** The read-only Linear key, read once when the host starts. It never leaves the host. */
  linear?: LinearOptions;
}

/** Looks up the folder for each repository, as the repository list shows it. */
export async function folderLookup(host: HostServices): Promise<(repository: string) => string | null> {
  const settings = await host.settings.read();
  const capturedRoots = await host.capturedRoots();
  try {
    const { repositories } = await reportRepositories(settings, { capturedRoots });
    const folders = new Map(repositories.map((entry) => [repositoryKey(entry.repository), entry.folder]));
    return (repository) => folders.get(repositoryKey(repository)) ?? null;
  } catch (error) {
    if (!isGitUnavailable(error)) throw error;
    return (repository) => {
      const folder = settings.folders[repositoryKey(repository)];
      if (folder === undefined) throw error;
      return folder;
    };
  }
}

export type HostRoute = "host" | "rescan" | "settings" | "update-settings" | "repositories" | "set-folder";

export const hostRoutes: ReadonlyArray<{ name: HostRoute; method: HttpMethod; path: string }> = [
  { name: "host", method: "GET", path: "/api/host" },
  { name: "rescan", method: "POST", path: "/api/host/rescan" },
  { name: "settings", method: "GET", path: "/api/settings" },
  { name: "update-settings", method: "PUT", path: "/api/settings" },
  { name: "repositories", method: "GET", path: "/api/repositories" },
  { name: "set-folder", method: "PUT", path: "/api/repositories/folder" },
];

type Context = LocalRouteContext<LocalDaemonInfo>;

const MAX_BODY_BYTES = 64 * 1024;

async function readJson(request: Context["request"]): Promise<Record<string, unknown>> {
  if (mediaType(request) !== "application/json") throw invalidRequest("Expected application/json", 415);
  let body: unknown;
  try {
    body = JSON.parse(decodeUtf8(await readBody(request, MAX_BODY_BYTES), "Request body"));
  } catch (error) {
    if (error instanceof SyntaxError) throw invalidRequest("Invalid JSON body");
    throw error;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw invalidRequest("Expected a JSON object");
  return body as Record<string, unknown>;
}

function settingsView(settings: HostSettings, currentEditor: string | null) {
  return { ...settings, currentEditor };
}

async function repositoryReport(host: HostServices, allowMissingGit = false) {
  const report = await reportRepositories(await host.settings.read(), { capturedRoots: await host.capturedRoots(), allowMissingGit });
  await host.settings.remember(report.repositories.map((entry) => entry.repository));
  return report;
}

export async function handleHostRoute(route: HostRoute, { request, response, headers }: Context, host: HostServices) {
  const reply = (body: unknown) => sendJson(response, 200, body, headers);
  try {
    switch (route) {
      case "host":
      case "rescan": {
        const info = await (route === "host" ? host.scanner.get() : host.scanner.rescan());
        return reply({ ...info, currentEditor: resolveEditor(await host.settings.read(), info) });
      }
      case "settings": {
        const [settings, info] = await Promise.all([host.settings.read(), host.scanner.get()]);
        return reply(settingsView(settings, resolveEditor(settings, info)));
      }
      case "update-settings": {
        const body = await readJson(request);
        const { editor, roots, autoArchiveDays, appearance } = body;
        if (editor !== undefined && editor !== null && !(editorIds as readonly unknown[]).includes(editor)) {
          throw invalidRequest("Unknown editor");
        }
        if (roots !== undefined && (!Array.isArray(roots) || roots.some((root) => typeof root !== "string"))) {
          throw invalidRequest("Expected roots as a list of folders");
        }
        if (autoArchiveDays !== undefined && !isAutoArchiveDays(autoArchiveDays)) {
          throw invalidRequest("autoArchiveDays must be 14, 30, 90 or null for never");
        }
        if (appearance !== undefined && !isAppearance(appearance)) {
          throw invalidRequest("appearance must be system, light or dark");
        }
        const settings = await host.settings.patch({
          ...(editor !== undefined && { editor: editor as typeof editorIds[number] | null }),
          ...(roots !== undefined && { roots: roots as string[] }),
          ...(autoArchiveDays !== undefined && { autoArchiveDays }),
          ...(appearance !== undefined && { appearance }),
        });
        return reply(settingsView(settings, resolveEditor(settings, await host.scanner.get())));
      }
      case "repositories": return reply(await repositoryReport(host));
      case "set-folder": {
        const { repository, folder } = await readJson(request);
        if (typeof repository !== "string") throw invalidRequest("Expected a repository");
        if (folder !== null && typeof folder !== "string") throw invalidRequest("Expected a folder or null");
        await host.settings.setFolder(repository, folder);
        return reply(await repositoryReport(host, true));
      }
    }
  } catch (error) {
    if (error instanceof SettingsError) throw invalidRequest(error.message);
    if (isGitUnavailable(error)) {
      throw new DaemonHttpError(503, "git_unavailable", error.message);
    }
    throw error;
  }
}
