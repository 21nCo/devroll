import { applyAppearance, storedAppearance, type Appearance } from "../theme/appearance";
import type { HostClient } from "./api";

/** The owner's System / Light / Dark choice: shown at once, saved with the host settings. */
export class AppearanceSetting {
  value = $state<Appearance>(storedAppearance());
  error = $state<string | null>(null);

  // False once the host has answered without an appearance.
  #kept = $state(true);
  #wanted: Appearance | null = null;
  // The choice `error` is about.
  #failed: Appearance | null = null;
  #saved: Appearance = this.value;
  #saving = false;
  #readAgain = false;
  // A read that started before a choice can finish after it. Only the newest may show.
  #version = 0;

  constructor(private readonly client: Pick<HostClient, "getAppearance" | "setAppearance">) {}

  get canSet() {
    return this.client.setAppearance !== undefined && this.#kept;
  }

  /** Picks up a choice made in another window or browser. */
  async refresh() {
    if (!this.client.getAppearance) return;
    if (this.#saving) {
      this.#readAgain = true;
      return;
    }
    const version = ++this.#version;
    let saved: Appearance | null;
    try {
      saved = await this.client.getAppearance();
    } catch {
      return; // Keep the last known appearance.
    }
    if (version !== this.#version) return;
    this.#confirm(saved);
    this.#showSaved();
  }

  /** Saves run one at a time, so the host ends on the last choice made. */
  async set(appearance: Appearance) {
    const save = this.client.setAppearance?.bind(this.client);
    if (!save) return;
    this.#version += 1;
    this.#wanted = appearance;
    this.#failed = null;
    this.error = null;
    this.value = appearance;
    // Not kept for the next page load until the host has it.
    applyAppearance(appearance, { keep: false });
    if (this.#saving) return;
    this.#saving = true;
    let failure: unknown = null;
    while (this.#wanted !== null || this.#readAgain) {
      if (this.#wanted !== null) {
        const next: Appearance = this.#wanted;
        this.#wanted = null;
        this.#failed = null;
        this.#readAgain = false; // The reply to this save is newer than a read asked for before it.
        try {
          const saved = await save(next);
          this.#confirm(saved);
          if (saved === null) throw new Error("This host does not keep it.");
        } catch (error) {
          failure = error ?? new Error("Unknown error");
          this.#failed = next;
          // The host may have saved it before the reply was lost.
          this.#readAgain = true;
        }
      } else {
        this.#readAgain = false;
        try {
          if (this.client.getAppearance) this.#confirm(await this.client.getAppearance());
        } catch { /* Keep the last known appearance. */ }
      }
    }
    this.#saving = false;
    this.#showSaved();
    if (this.#failed === null) return;
    this.error = `Could not save the appearance. ${failure instanceof Error ? failure.message : String(failure)}`;
  }

  /** Takes the host's answer; null means it does not keep the appearance, so the page follows the system. */
  #confirm(saved: Appearance | null) {
    this.#kept = saved !== null;
    this.#saved = saved ?? "system";
    if (saved !== this.#failed) return;
    this.#failed = null;
    this.error = null;
  }

  #showSaved() {
    this.value = this.#saved;
    applyAppearance(this.#saved);
  }
}
