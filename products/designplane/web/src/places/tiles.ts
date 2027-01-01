import { placeUrlPath, type Brand, type PlacesInfo, type PluginFile, type PluginPlace } from "@designplane/core";
import { placeLabelWidth, tileId, type TileSpec } from "../canvas/layout";
import { findingOf } from "./findings";
import { versionsToAsk, type VersionChoice } from "./versions";

export const NO_PLACES: PlacesInfo = { plugins: [], brands: [], problems: [] };
export const PLACE_THEMES = ["light", "dark"] as const;
export type PlaceTheme = typeof PLACE_THEMES[number];

export function placeTile(plugin: PluginFile, place: PluginPlace, brand: Brand, asset: string, theme: PlaceTheme, revision: string, choice: VersionChoice): TileSpec {
  const sourceId = `place:${plugin.name}/${place.id}/${brand.id}`;
  const finding = findingOf(plugin, place, brand, asset, theme, choice);
  return {
    id: tileId(sourceId, place.whole.width, theme), kind: "place", sourceId, frameId: null, filePath: null,
    name: `${brand.name} · ${place.title}`, width: place.whole.width, variants: {}, variantLabel: theme === "light" ? "Light" : "Dark",
    labelWidth: placeLabelWidth(place.title, place.whole.width, finding),
    urlPath: placeUrlPath({ plugin: plugin.name, place: place.id, brand: brand.id, asset, theme, size: "whole", versions: versionsToAsk(brand, place.shows, choice) }),
    place: { plugin: plugin.title, pluginName: plugin.name, brand: brand.id, about: asset, title: place.title, icon: place.icon, height: place.whole.height, corners: place.corners ?? 0, revision, ...(finding === null ? {} : { finding }) },
  };
}
