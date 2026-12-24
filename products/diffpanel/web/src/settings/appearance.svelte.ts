import { applyAppearance, keepAppearance, storedAppearance, type Appearance } from "../theme/appearance";
import type { HostClient } from "./api";
import { SavedSetting } from "./saved-setting.svelte";

/** The owner's System / Light / Dark choice. A host that does not keep it answers null, and the page follows the system. */
export class AppearanceSetting extends SavedSetting<Appearance, null> {
  constructor(client: Pick<HostClient, "getAppearance" | "setAppearance">) {
    super(
      { read: client.getAppearance?.bind(client), save: client.setAppearance?.bind(client) },
      { name: "appearance", initial: storedAppearance(), absent: null, fallback: "system" },
    );
  }

  protected override shown(appearance: Appearance) {
    applyAppearance(appearance);
  }

  protected override confirmed(appearance: Appearance) {
    keepAppearance(appearance);
  }
}
