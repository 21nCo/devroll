import { applyAppearance, storedAppearance, type Appearance } from "../theme/appearance";
import type { HostClient } from "./api";

/** The owner's System / Light / Dark choice: shown at once, saved with the host settings. */
export class AppearanceSetting {
  value = $state<Appearance>(storedAppearance());
  error = $state<string | null>(null);

  #saved: Appearance = this.value;
  #wanted: Appearance | null = null;
  #saving = false;
  // A read that started before a choice can finish after it. Only the newest may show.
  #version = 0;

  constructor(private readonly client: Pick<HostClient, "getAppearance" | "setAppearance">) {}

  get canSet() {
    return this.client.setAppearance !== undefined;
  }

  /** Picks up a choice made in another window or browser. */
  async refresh() {
    if (!this.client.getAppearance || this.#saving) return;
    const version = ++this.#version;
    let saved: Appearance;
    try {
      saved = await this.client.getAppearance();
    } catch {
      return; // Keep the last known appearance.
    }
    if (version !== this.#version) return;
    this.#saved = saved;
    this.#show(saved);
  }

  /** Saves run one at a time, so the host ends on the last choice made. */
  async set(appearance: Appearance) {
    const save = this.client.setAppearance?.bind(this.client);
    if (!save) return;
    this.#version += 1;
    this.error = null;
    this.#wanted = appearance;
    this.#show(appearance);
    if (this.#saving) return;
    this.#saving = true;
    let failure: unknown = null;
    while (this.#wanted !== null) {
      const next: Appearance = this.#wanted;
      this.#wanted = null;
      failure = null;
      try {
        this.#saved = await save(next);
      } catch (error) {
        failure = error ?? new Error("Unknown error");
      }
    }
    this.#saving = false;
    if (failure === null) return;
    this.#show(this.#saved);
    this.error = `Could not save the appearance. ${failure instanceof Error ? failure.message : String(failure)}`;
    // The host may have saved it before the reply was lost.
    await this.refresh();
  }

  #show(appearance: Appearance) {
    this.value = appearance;
    applyAppearance(appearance);
  }
}
