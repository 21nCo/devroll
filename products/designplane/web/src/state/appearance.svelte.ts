import type { KeepView } from "../lib/view";
import { DARK_QUERY, loadAppearance, resolveThemeMode, saveAppearance, type Appearance, type ThemeMode } from "../theme/appearance";

/** The colour scheme: follows the system until the owner picks Light or Dark. */
export class AppearanceState {
  choice = $state<Appearance>("system");
  systemDark = $state(false);
  readonly mode: ThemeMode = $derived(resolveThemeMode(this.choice, this.systemDark));

  readonly #show: (mode: ThemeMode) => void;
  #keep: KeepView | null = null;

  constructor(show: (mode: ThemeMode) => void) {
    this.#show = show;
    this.choice = loadAppearance();
  }

  /** Starts following the system. Returns the function that stops it. */
  start(): () => void {
    const media = window.matchMedia(DARK_QUERY);
    const update = () => {
      this.systemDark = media.matches;
      this.#show(this.mode);
    };
    media.addEventListener("change", update);
    update();
    return () => media.removeEventListener("change", update);
  }

  /** Takes the project's choice, and keeps later ones there. The browser's copy only serves the first paint of a reload. */
  follow(kept: Appearance | undefined, keep: KeepView): void {
    this.#keep = keep;
    this.#set(kept ?? "system");
  }

  choose(choice: Appearance): void {
    this.#set(choice);
    this.#keep?.({ appearance: choice });
  }

  #set(choice: Appearance): void {
    this.choice = choice;
    saveAppearance(choice);
    this.#show(this.mode);
  }
}
