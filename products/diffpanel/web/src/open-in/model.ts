/// <reference lib="es2024.string" />
import { getContext, setContext } from "svelte";
import { editorLink, type EditorId } from "diffpanel";
import { githubRepository, relativeEvidencePath } from "../evidence/model";
import type { RepositoryFolder } from "../settings/api";
import type { HostSession } from "../settings/session.svelte";

export interface FileLocation {
  path: string;
  line: number;
}

/** The extension provides this bridge when it mounts the review (ROLL-161). */
export interface EditorBridge {
  kind: "extension";
  currentEditor: Extract<EditorId, "vscode" | "cursor">;
  openHere(location: FileLocation): void | Promise<void>;
  openExternal(href: string): void | Promise<void>;
}

interface HostTools {
  getSession(): HostSession | undefined;
  getBridge(): EditorBridge | undefined;
  openSettings(): void;
}

const key = Symbol("Diffpanel host tools");
export const getHostTools = () => getContext<HostTools | undefined>(key);
export const setHostTools = (tools: HostTools) => setContext(key, tools);

/** Normalizes a repository reference for the daemon's owner/name index. */
export function repositoryName(reference: string | undefined): string | undefined {
  const input = reference?.trim();
  const remote = input?.replace(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/)/, "https://github.com/");
  const name = remote?.startsWith("https://") ? githubRepository(remote) : input;
  if (name && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name) &&
      !name.split("/").some((part) => part === "." || part === "..")) return name;
  return undefined;
}

export function checkoutPath(repositories: readonly RepositoryFolder[], repo: string | undefined, evidencePath: string): string | null {
  const path = relativeEvidencePath(evidencePath);
  const folder = repositories.find((entry) => entry.repository.toLowerCase() === repo?.toLowerCase())?.folder;
  // Requests name files relative to a checkout. Only host-provided POSIX folders are used for editor links.
  if (!folder?.startsWith("/") || !path.isWellFormed() || /[\\\0]/.test(path) ||
      path.split("/").some((part) => !part || part === "." || part === "..")) return null;
  return folder.endsWith("/") ? folder + path : `${folder}/${path}`;
}

export function fileLink(editor: EditorId, location: FileLocation): string | undefined {
  try {
    return editorLink(editor, location.path, location.line);
  } catch {
    // The contract requires an encodable absolute path and a positive safe line.
    return undefined;
  }
}
