import type { DetectedEditor, EditorId, HostInfo } from "./schema";

// In Diffpanel the host detects editors and hands the page a HostInfo. The mockup replays one: the "Host" control in
// Iterbar's Dev sheet (or `&host=cli|extension|none` in the URL) switches between Diffpanel's CLI, the extension, and a
// machine where nothing was found.
export type HostScenario = "cli" | "extension" | "none";

const FOUND: DetectedEditor[] = [
  { id: "vscode", name: "VS Code", found: { via: "cli", command: "code" } },
  { id: "cursor", name: "Cursor", found: { via: "cli", command: "cursor" } },
  { id: "zed", name: "Zed", found: { via: "app", bundle: "/Applications/Zed.app" } },
];

/** Each editor's link for opening a file at a line. The page builds it; the OS hands it to the editor. */
const LINKS: Record<EditorId, (abs: string, line: number) => string> = {
  vscode: (p, l) => `vscode://file${p}:${l}`,
  cursor: (p, l) => `cursor://file${p}:${l}`,
  windsurf: (p, l) => `windsurf://file${p}:${l}`,
  zed: (p, l) => `zed://file${p}:${l}`,
  sublime: (p, l) => `subl://open?url=file://${encodeURIComponent(p)}&line=${l}`,
  idea: (p, l) => `idea://open?file=${encodeURIComponent(p)}&line=${l}`,
};
export const openLink = (e: DetectedEditor, abs: string, line: number) => LINKS[e.id](abs, line);
export const foundHow = (e: DetectedEditor) => (e.found.via === "cli" ? `${e.found.command} on PATH` : e.found.bundle);

class Host {
  scenario = $state<HostScenario>("cli");
  scannedAt = $state(new Date().toISOString());
  scanning = $state(false);

  get info(): HostInfo {
    const base = { scannedAt: this.scannedAt };
    if (this.scenario === "none") return { ...base, kind: "cli", editors: [] };
    if (this.scenario === "extension") return { ...base, kind: "extension", currentEditor: "vscode", editors: FOUND };
    return { ...base, kind: "cli", editors: FOUND };
  }
  get editors() {
    return this.info.editors;
  }
  /** The editor the extension runs inside, if any. */
  get here(): DetectedEditor | undefined {
    const id = this.info.currentEditor;
    return id ? this.editors.find((e) => e.id === id) : undefined;
  }
  hostLabel() {
    return this.info.kind === "extension" ? `the ${this.here?.name ?? "editor"} extension` : "the diffpanel CLI";
  }
  /** Mockup: the host scans again; the result is the same seed. */
  rescan(done?: (n: number) => void) {
    this.scanning = true;
    setTimeout(() => {
      this.scanning = false;
      this.scannedAt = new Date().toISOString();
      done?.(this.editors.length);
    }, 700);
  }
}

export const host = new Host();
