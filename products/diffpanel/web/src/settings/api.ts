import type { EditorId, HostInfo } from "diffpanel";
import { apiFailure } from "../lib/api";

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
  getRepositories(): Promise<{ repositories: RepositoryFolder[] }>;
  /** Absent when the host cannot change checkouts, in which case Settings only lists them. */
  setFolder?(repository: string, folder: string): Promise<{ repositories: RepositoryFolder[] }>;
}

export function createHostClient(fetcher: typeof fetch = (input, init) => fetch(input, init)): HostClient {
  async function request<T>(url: string, method = "GET", body?: object): Promise<T> {
    const headers = new Headers({ accept: "application/json" });
    if (body) headers.set("content-type", "application/json");
    const response = await fetcher(url, { method, headers, body: body && JSON.stringify(body), cache: "no-store" });
    if (!response.ok) throw await apiFailure(response);
    return await response.json() as T;
  }

  return {
    getHost: () => request("/api/host"),
    getSettings: () => request("/api/settings"),
    rescan: () => request("/api/host/rescan", "POST"),
    setEditor: (editor) => request("/api/settings", "PUT", { editor }),
    getRepositories: () => request("/api/repositories"),
    setFolder: (repository, folder) => request("/api/repositories/folder", "PUT", { repository, folder }),
  };
}
