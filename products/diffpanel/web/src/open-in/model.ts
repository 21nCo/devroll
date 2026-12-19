/// <reference lib="es2024.string" />
import { getContext, setContext } from "svelte";
import { editorLink, type EditorId } from "diffpanel";
import type { CodeEvidence, DiffEvidence } from "../evidence/model";
import type { RepositoryFolder } from "../settings/api";
import type { HostSession } from "../settings/session.svelte";

export type FileEvidence = CodeEvidence | DiffEvidence;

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

export function fileLine(evidence: FileEvidence): number {
  if (evidence.type === "code") return evidence.focusLines?.[0] ?? evidence.startLine;
  const start = Number(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/m.exec(evidence.patch)?.[1]);
  return Number.isSafeInteger(start) && start > 0 ? start : 1;
}

export function checkoutPath(repositories: readonly RepositoryFolder[], repo: string | undefined, path: string): string | null {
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
