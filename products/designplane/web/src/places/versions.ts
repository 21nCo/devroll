/** The versions of a brand's assets: which one is looked at, in every place of the brand. */
import { assetVersions, type Brand } from "@designplane/core";

/** By brand and asset type, the name of the version the owner chose to look at. */
export type VersionChoice = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** The version an asset shows: the chosen one while it has it, else its first. Null for an asset that is one file. */
export function shownVersion(brand: Brand, type: string, choice: VersionChoice): string | null {
  const names = assetVersions(brand.assets[type]);
  const wanted = choice[brand.id]?.[type];
  return wanted !== undefined && names.includes(wanted) ? wanted : names[0] ?? null;
}

/** Of these types, those that show another version than their first, as an address names them. */
export function versionsToAsk(brand: Brand, types: readonly string[], choice: VersionChoice): Record<string, string> {
  return Object.fromEntries(types.flatMap((type) => {
    const shown = shownVersion(brand, type, choice);
    return shown === null || shown === assetVersions(brand.assets[type])[0] ? [] : [[type, shown]];
  }));
}
