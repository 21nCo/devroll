export const HOST_INFO_KIND = "diffpanel.host/1";

export const editorIds = ["vscode", "cursor", "windsurf", "zed", "sublime", "idea"] as const;
export type EditorId = typeof editorIds[number];

export interface DetectedEditor {
  id: EditorId;
  name: string;
  /** The command looked up on PATH. */
  command: string;
  found: { via: "path"; path: string } | { via: "app"; path: string };
}

export interface HostInfo {
  kind: typeof HOST_INFO_KIND;
  /** The owner's saved editor while it is still detected, otherwise the first detected editor in the fixed list order, or null when none was found. */
  currentEditor: EditorId | null;
  scannedAt: string;
  editors: DetectedEditor[];
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** Builds the link that opens an absolute POSIX path at a line in the editor. */
export function editorLink(editor: EditorId, absolutePath: string, line: number): string {
  if (!absolutePath.startsWith("/")) throw new Error("Expected an absolute path");
  if (!Number.isSafeInteger(line) || line < 1) throw new Error("Expected a line of at least 1");
  switch (editor) {
    case "vscode": return `vscode://file${encodePath(absolutePath)}:${line}`;
    case "cursor": return `cursor://file${encodePath(absolutePath)}:${line}`;
    case "windsurf": return `windsurf://file${encodePath(absolutePath)}:${line}`;
    case "zed": return `zed://file${encodePath(absolutePath)}:${line}`;
    case "sublime": return `subl://open?url=${encodeURIComponent(`file://${encodePath(absolutePath)}`)}&line=${line}`;
    case "idea": return `idea://open?file=${encodeURIComponent(absolutePath)}&line=${line}`;
  }
}
