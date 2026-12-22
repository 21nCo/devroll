import type { HostClient } from "./api";

/** The auto-archive choices in days; null is Never. The host accepts no others. */
export const AUTO_ARCHIVE_CHOICES = [null, 14, 30, 90] as const;
export type AutoArchiveDays = (typeof AUTO_ARCHIVE_CHOICES)[number];
export const RECOMMENDED_AUTO_ARCHIVE_DAYS = 30;

/** When done items archive on their own: a choice shows at once and is saved with the host settings. */
export class AutoArchiveSetting {
  /** Undefined until the host has answered, and when it does not keep the setting. */
  days = $state<number | null | undefined>();
  error = $state<string | null>(null);

  #saved: number | null | undefined;
  #wanted: { days: AutoArchiveDays } | null = null;
  #saving = false;
  // A read that started before a choice can finish after it. Only the newest may show.
  #version = 0;

  constructor(private readonly client: Pick<HostClient, "getAutoArchive" | "setAutoArchive">) {}

  get canSet() {
    return this.client.setAutoArchive !== undefined && this.days !== undefined;
  }

  /** Picks up a choice made in another window or browser. */
  async refresh() {
    if (!this.client.getAutoArchive || this.#saving) return;
    const version = ++this.#version;
    try {
      const days = await this.client.getAutoArchive();
      if (version === this.#version) this.days = this.#saved = days;
    } catch { /* Keep the last known choice. */ }
  }

  /** Saves run one at a time, so the host ends on the last choice made. */
  async set(days: AutoArchiveDays) {
    const save = this.client.setAutoArchive?.bind(this.client);
    if (!save) return;
    this.#version += 1;
    this.#wanted = { days };
    this.days = days;
    this.error = null;
    if (this.#saving) return;
    this.#saving = true;
    let failed: { days: AutoArchiveDays; reason: string } | null = null;
    while (this.#wanted !== null) {
      const next: { days: AutoArchiveDays } = this.#wanted;
      this.#wanted = null;
      failed = null;
      try {
        this.#saved = await save(next.days);
      } catch (error) {
        failed = { days: next.days, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    this.#saving = false;
    this.days = this.#saved;
    if (!failed) return;
    this.error = `Could not save the auto-archive choice. ${failed.reason}`;
    // The host may have saved it before the reply was lost.
    const version = this.#version + 1;
    await this.refresh();
    if (version === this.#version && this.#saved === failed.days) this.error = null;
  }
}
