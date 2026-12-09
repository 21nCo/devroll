// Local preferences (Settings). In Diffpanel these live in the user's local config; the mockup keeps them in localStorage.
export interface Editor {
  id: string;
  label: string;
  /** How Diffpanel asks the OS to open a file at a line. */
  url: (abs: string, line: number) => string;
}

export const EDITORS: Editor[] = [
  { id: "vscode", label: "VS Code", url: (p, l) => `vscode://file${p}:${l}` },
  { id: "cursor", label: "Cursor", url: (p, l) => `cursor://file${p}:${l}` },
  { id: "zed", label: "Zed", url: (p, l) => `zed://file${p}:${l}` },
  { id: "idea", label: "IntelliJ IDEA", url: (p, l) => `idea://open?file=${encodeURIComponent(p)}&line=${l}` },
  { id: "webstorm", label: "WebStorm", url: (p, l) => `webstorm://open?file=${encodeURIComponent(p)}&line=${l}` },
  { id: "sublime", label: "Sublime Text", url: (p, l) => `subl://open?url=file://${encodeURIComponent(p)}&line=${l}` },
];

const KEY = "diffpanel-mockup-settings";

class Settings {
  /** Editor id, or "ask" to pick from the menu each time. */
  editor = $state<string>("vscode");
  open = $state(false);
  toast = $state<string | null>(null);
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
      if (typeof saved.editor === "string") this.editor = saved.editor;
    } catch { /* first run */ }
  }
  setEditor(id: string) {
    this.editor = id;
    localStorage.setItem(KEY, JSON.stringify({ editor: id }));
  }
  get defaultEditor(): Editor | undefined {
    return EDITORS.find((e) => e.id === this.editor);
  }
  say(text: string) {
    this.toast = text;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => (this.toast = null), 3600);
  }
}

export const settings = new Settings();
