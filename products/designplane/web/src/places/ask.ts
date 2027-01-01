/** What an agent is asked about a brand's assets. It edits the files; Designplane writes none. */
import { ASSETS_FILE_NAME, assetDefinitions, assetFile, assetFilePaths, assetVersions, type AssetFile, type Brand, type PlacesInfo, type PluginAssetType } from "@designplane/core";

/** Every asset type a brand lacks and a place names in `viewer`, but none that stands for several others. */
export function missingAssets({ plugins }: PlacesInfo, brand: Brand): (PluginAssetType & { plugin: string })[] {
  const missing = new Map<string, PluginAssetType & { plugin: string }>();
  for (const { plugin } of plugins) for (const type of plugin.assets) {
    if (missing.has(type.id) || type.standsFor || Object.hasOwn(brand.assets, type.id)) continue;
    if (plugin.places.some(({ viewer }) => Object.hasOwn(viewer, type.id))) missing.set(type.id, { ...type, plugin: plugin.name });
  }
  return [...missing.values()];
}

/** The type with this id, as the first plugin that has it describes it. */
export const assetType = ({ plugins }: PlacesInfo, id: string, owner?: string): PluginAssetType | undefined =>
  assetDefinitions(plugins, owner).find(({ type }) => type.id === id)?.type;

/** What an asset is called on the canvas and in the chat, for example `asset:<plugin>/<type>/<brand>`. */
export function assetSource({ plugins }: PlacesInfo, brand: string, type: string, owner?: string): string | null {
  const plugin = assetDefinitions(plugins, owner).find((entry) => entry.type.id === type)?.plugin;
  return plugin === undefined ? null : `asset:${plugin}/${type}/${brand}`;
}

/** The brand and the asset type behind an {@link assetSource}; null for anything else, and once either is gone. */
export function assetOfSource(info: PlacesInfo, sourceId: string | null): { brand: Brand; type: PluginAssetType } | null {
  const [, plugin, typeId, brandId] = sourceId?.match(/^asset:([^/]+)\/([^/]+)\/([^/]+)$/) ?? [];
  const brand = info.brands.find((each) => each.brand.id === brandId)?.brand;
  const type = typeId === undefined ? undefined : assetType(info, typeId, plugin);
  return brand && type ? { brand, type } : null;
}

const entryOf = (framesDirectory: string, brand: Brand, type: string) =>
  `In ${framesDirectory.replace(/\/+$/, "")}/${ASSETS_FILE_NAME}, in the entry of the brand ${JSON.stringify(brand.id)}, set "assets" → ${JSON.stringify(type)}`;

/** Asks for an asset the brand lacks: the file to make beside its others, its size, and the entry to add. */
export function askMessage(brand: Brand, type: PluginAssetType, framesDirectory: string): string {
  const beside = assetFilePaths(brand)[0]?.path ?? `${framesDirectory.replace(/\/+$/, "")}/${brand.id}/`;
  const file = `${beside.slice(0, beside.lastIndexOf("/") + 1)}${brand.id}-${type.id}.svg`;
  return `Make the ${type.title} of ${brand.name}, exactly ${type.width} × ${type.height}, as a new file ${file}. ${entryOf(framesDirectory, brand, type.id)} to ${JSON.stringify(file)}.`;
}

const pathsOf = (file: AssetFile) => (typeof file === "string" ? [file] : [file.light, file.dark]);

/** Asks to keep one version of an asset: its file, its size, and the entry that names only this file afterwards. */
export function winnerMessage(brand: Brand, type: PluginAssetType, version: string, framesDirectory: string): string {
  const kept = assetFile(brand, type.id, version)!;
  const rest = assetVersions(brand.assets[type.id]).filter((name) => name !== version);
  return `Keep the version ${JSON.stringify(version)} of the ${type.title} of ${brand.name}, exactly ${type.width} × ${type.height}: ${[...new Set(pathsOf(kept))].join(" and ")}. `
    + `${entryOf(framesDirectory, brand, type.id)} to ${JSON.stringify(kept)}, and remove the other versions: ${rest.join(", ")}.`;
}

/** First messages that suit a picture. */
export const ASSET_STARTERS = [
  { label: "Make the text larger", text: "Make the text larger, so it can still be read where this is shown small." },
  { label: "Two more versions", text: "Make two more versions of this, each with a different idea." },
  { label: "Fit every crop", text: "Move what matters inside the crop and safe areas of every place this appears in." },
  { label: "Check it on dark", text: "Check this in the dark places and fix what disappears." },
];
