import type { EditorId, HostInfo } from "diffpanel";
import { apiFailure } from "../lib/api";
import { readAppearance, type Appearance } from "../theme/appearance";

export interface RepositoryFolder {
  repository: string;
  folder: string | null;
  source: "set" | "found" | null;
}

interface EditorSettings {
  editor: EditorId | null;
  /** Days after which done items archive, or null for Never. Absent from an older daemon. */
  autoArchiveDays?: number | null;
}

export interface HostClient {
  getHost(): Promise<HostInfo>;
  getSettings(): Promise<EditorSettings>;
  rescan(): Promise<HostInfo>;
  setEditor(editor: EditorId): Promise<EditorSettings>;
  /** Both absent, or answering null, when the host does not keep the appearance. Settings then leaves it out. */
  getAppearance?(): Promise<Appearance | null>;
  setAppearance?(appearance: Appearance): Promise<Appearance | null>;
  /** The auto-archive age in days, null for Never. Both absent, or answering undefined, when the host does not keep it. */
  getAutoArchive?(): Promise<number | null | undefined>;
  setAutoArchive?(days: number | null): Promise<number | null | undefined>;
  getRepositories(): Promise<{ repositories: RepositoryFolder[] }>;
  /** Absent when the host cannot change checkouts, in which case Settings only lists them. */
  setFolder?(repository: string, folder: string): Promise<{ repositories: RepositoryFolder[]; warning?: string }>;
}

export function createHostClient(fetcher: typeof fetch = (input, init) => fetch(input, init)): HostClient {
  async function request<T>(url: string, method = "GET", body?: object): Promise<T> {
    const headers = new Headers({ accept: "application/json" });
    if (body) headers.set("content-type", "application/json");
    const response = await fetcher(url, { method, headers, body: body && JSON.stringify(body), cache: "no-store" });
    if (!response.ok) throw await apiFailure(response);
    return await response.json() as T;
  }

  // A daemon still running from before an upgrade answers without the field.
  const appearanceOf = (settings: { appearance?: unknown }) =>
    settings.appearance === undefined ? null : readAppearance(settings.appearance);

  return {
    getHost: () => request("/api/host"),
    getSettings: () => request("/api/settings"),
    rescan: () => request("/api/host/rescan", "POST"),
    setEditor: (editor) => request("/api/settings", "PUT", { editor }),
    getAppearance: async () => appearanceOf(await request("/api/settings")),
    setAppearance: async (appearance) => appearanceOf(await request("/api/settings", "PUT", { appearance })),
    getAutoArchive: async () => (await request<EditorSettings>("/api/settings")).autoArchiveDays,
    setAutoArchive: async (autoArchiveDays) => (await request<EditorSettings>("/api/settings", "PUT", { autoArchiveDays })).autoArchiveDays,
    getRepositories: () => request("/api/repositories"),
    setFolder: (repository, folder) => request("/api/repositories/folder", "PUT", { repository, folder }),
  };
}
