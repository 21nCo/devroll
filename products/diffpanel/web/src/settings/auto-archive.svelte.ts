import type { HostClient } from "./api";
import { SavedSetting } from "./saved-setting.svelte";

/** The auto-archive choices in days; null is Never. The host accepts no others. */
export const AUTO_ARCHIVE_CHOICES = [null, 14, 30, 90] as const;
export type AutoArchiveDays = (typeof AUTO_ARCHIVE_CHOICES)[number];
export const RECOMMENDED_AUTO_ARCHIVE_DAYS = 30;

/** When done items archive on their own. Undefined until the host has answered, and when it does not keep the setting. */
export class AutoArchiveSetting extends SavedSetting<number | null | undefined, undefined> {
  constructor(client: Pick<HostClient, "getAutoArchive" | "setAutoArchive">) {
    const save = client.setAutoArchive?.bind(client);
    super(
      { read: client.getAutoArchive?.bind(client), save: save && ((days) => save(days ?? null)) },
      { name: "auto-archive choice", initial: undefined, absent: undefined, fallback: undefined },
    );
  }

  get days() {
    return this.value;
  }

  override get canSet() {
    return super.canSet && this.days !== undefined;
  }
}
