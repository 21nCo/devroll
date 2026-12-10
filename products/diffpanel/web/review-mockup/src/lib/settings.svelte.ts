// Local preferences (Settings). In Diffpanel these live in the user's local config; the mockup keeps them in localStorage.
import type { DetectedEditor } from "./schema";
import { host } from "./host.svelte";

const KEY = "diffpanel-mockup-settings";

class Settings {
  /** The chosen default editor's id. Only a detected editor counts; otherwise the first one found is the default. */
  editor = $state<string | null>(null);
  open = $state(false);
  toast = $state<{ text: string; detail?: string } | null>(null);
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
  get defaultEditor(): DetectedEditor | undefined {
    return host.editors.find((e) => e.id === this.editor) ?? host.editors[0];
  }
  say(text: string, detail?: string) {
    this.toast = { text, detail };
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => (this.toast = null), 4200);
  }
}

export const settings = new Settings();
