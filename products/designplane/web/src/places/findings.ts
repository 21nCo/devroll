/** What goes wrong in a place, in the plugin's own words. It holds for every file of the asset types it names. */
import { assetFile, type Brand, type PluginFile, type PluginPlace } from "@designplane/core";
import { shownVersion, type VersionChoice } from "./versions";

/** The place's finding for the brand's files while `asset` is looked at, or null. */
export function findingOf(plugin: PluginFile, { finding }: PluginPlace, brand: Brand, asset: string, theme: "light" | "dark", choice: VersionChoice = {}): string | null {
  if (!finding || (finding.theme !== undefined && finding.theme !== theme)) return null;
  const standsFor = (type: string) => plugin.assets.find(({ id }) => id === type)?.standsFor ?? [];
  const counts = finding.assets.some((type) => {
    // One type takes the place of others only while it is looked at. The others are not on the page then.
    if (type !== asset && (standsFor(asset).includes(type) || standsFor(type).length > 0)) return false;
    const file = assetFile(brand, type, shownVersion(brand, type, choice) ?? undefined);
    return file !== undefined && (finding.theme === undefined || typeof file === "object");
  });
  return counts ? finding.text : null;
}
