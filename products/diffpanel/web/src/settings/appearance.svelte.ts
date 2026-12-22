import { applyAppearance, keepAppearance, storedAppearance, type Appearance } from "../theme/appearance";
import type { HostClient } from "./api";

/** The owner's System / Light / Dark choice: shown at once, saved with the host settings. */
export class AppearanceSetting {
  value = $state<Appearance>(storedAppearance());
  error = $state<string | null>(null);

  // False once the host has answered without an appearance.
  #kept = $state(true);
  #saved: Appearance = this.value;
  #wanted: Appearance | null = null;
  #failed: { appearance: Appearance; reason: string } | null = null;
  #saving = false;
  #readAfterSave = false;
  // A read that started before a choice can finish after it. Only the newest may show.
  #version = 0;

  constructor(private readonly client: Pick<HostClient, "getAppearance" | "setAppearance">) {}

  get canSet() {
    return this.client.setAppearance !== undefined && this.#kept;
  }

  /** Picks up a choice made in another window or browser. */
  async refresh() {
    if (this.#saving) this.#readAfterSave = true;
    else await this.#read();
  }

  /** Saves run one at a time, so the host ends on the last choice made. */
  async set(appearance: Appearance) {
    const save = this.client.setAppearance?.bind(this.client);
    if (!save) return;
    this.#version += 1;
    this.#wanted = appearance;
    this.error = null;
    this.#show(appearance);
    if (this.#saving) return;
    this.#saving = true;
    while (this.#wanted !== null) {
      const next: Appearance = this.#wanted;
      this.#wanted = null;
      this.#failed = null;
      this.#readAfterSave = false;
      try {
        const saved = await save(next);
        this.#confirm(saved);
        if (saved === null) throw new Error("This host does not keep it.");
      } catch (error) {
        this.#failed = { appearance: next, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    this.#saving = false;
    // After a failure too: the host may have saved it before the reply was lost.
    if (this.#failed !== null || this.#readAfterSave) await this.#read();
    else this.#show(this.#saved);
  }

  /** Shows what the host holds, or the last answer it gave, and says so if the last choice is not saved. */
  async #read() {
    if (!this.client.getAppearance && this.#failed === null) return;
    const version = ++this.#version;
    let saved: Appearance | null | undefined;
    try {
      saved = await this.client.getAppearance?.();
    } catch { /* Keep the last known appearance. */ }
    if (version !== this.#version) return;
    if (saved !== undefined) this.#confirm(saved);
    this.#show(this.#saved);
    this.error = this.#failed && `Could not save the appearance. ${this.#failed.reason}`;
  }

  /** Takes the host's answer; null means it does not keep the appearance, so the page follows the system. */
  #confirm(saved: Appearance | null) {
    this.#kept = saved !== null;
    this.#saved = saved ?? "system";
    keepAppearance(this.#saved);
    if (saved === this.#failed?.appearance) this.#failed = null;
  }

  #show(appearance: Appearance) {
    this.value = appearance;
    applyAppearance(appearance);
  }
}
