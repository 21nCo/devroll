/** The viewer: one asset of a brand in each of its places, at real size. */
import type { Brand, PlacesInfo, PluginFile, PluginPlace } from "@designplane/core";
import { clampTileHeight, METRICS, type TileBox, type TileSpec } from "../canvas/layout";
import type { Size } from "../canvas/view";
import { assetType } from "./ask";
import { themesOf, type PlaceThemeChoice } from "./plan";
import { placeTile } from "./tiles";
import type { VersionChoice } from "./versions";

/** What the viewer shows: a brand's asset in one place of a plugin. */
export interface ViewerAt { brand: string; asset: string; plugin: string; place: string }
export interface ViewerPlace { plugin: PluginFile; place: PluginPlace; brand: Brand; revision: string }

const MARGIN = 24;
const NARROWEST = 320;

const brandOf = (info: PlacesInfo, id: string) => info.brands.find(({ brand }) => brand.id === id);
export const isAt = ({ plugin, place }: ViewerPlace, at: Pick<ViewerAt, "plugin" | "place">): boolean => plugin.name === at.plugin && place.id === at.place;

/** The places that name the asset's type in `viewer`, in the order of their numbers there. */
export function viewerPlaces(info: PlacesInfo, brandId: string, asset: string): ViewerPlace[] {
  const found = brandOf(info, brandId);
  if (!found || !Object.hasOwn(found.brand.assets, asset)) return [];
  return info.plugins.flatMap(({ plugin, revision }) => plugin.places
    .filter(({ viewer }) => Object.hasOwn(viewer, asset))
    .sort((one, other) => one.viewer[asset]! - other.viewer[asset]!)
    .map((place) => ({ plugin, place, brand: found.brand, revision: `${revision} ${found.revision}` })));
}

/** The brand's assets that have a place, in the order of the brand's own file. */
export function viewerAssets(info: PlacesInfo, brandId: string, plugin?: string): { id: string; title: string }[] {
  return Object.keys(brandOf(info, brandId)?.brand.assets ?? {})
    .filter((id) => viewerPlaces(info, brandId, id).length > 0)
    .map((id) => ({ id, title: (assetType(info, id, plugin) ?? assetType(info, id))?.title ?? id }));
}

/** Where the viewer opens for an asset, or for the brand's first one. */
export function viewerStart(info: PlacesInfo, brand: string, asset = viewerAssets(info, brand)[0]?.id, plugin?: string): ViewerAt | null {
  const places = asset === undefined ? [] : viewerPlaces(info, brand, asset);
  const first = places.find((entry) => entry.plugin.name === plugin) ?? places[0];
  return first && asset !== undefined ? { brand, asset, plugin: first.plugin.name, place: first.place.id } : null;
}

/** What is shown after the plugins or brands changed: the same place, else the asset's first, else nothing. */
export function viewerNow(info: PlacesInfo, at: ViewerAt | null): ViewerAt | null {
  if (at === null) return null;
  return viewerPlaces(info, at.brand, at.asset).some((each) => isAt(each, at)) ? at : viewerStart(info, at.brand, at.asset, at.plugin);
}

/** The place before or after this one in the asset's list, round the end. */
export function viewerNext(info: PlacesInfo, at: ViewerAt, by: 1 | -1): ViewerAt {
  const places = viewerPlaces(info, at.brand, at.asset);
  const next = places[(places.findIndex((each) => isAt(each, at)) + by + places.length) % places.length];
  return next ? { ...at, plugin: next.plugin.name, place: next.place.id } : at;
}

/** The place as whole windows, no wider than there is room for. */
export function viewerTiles({ plugin, place, brand, revision }: ViewerPlace, asset: string, choice: PlaceThemeChoice, room: number, versions: VersionChoice = {}): TileSpec[] {
  const width = Math.max(NARROWEST, Math.min(place.whole.width, room - MARGIN * 2));
  return themesOf(choice).map((theme) => {
    const tile = placeTile(plugin, place, brand, asset, theme, revision, versions);
    return { ...tile, id: `${tile.id}@viewer`, width };
  });
}

/** Light and dark beside each other where both fit, else dark under light. One window stands in the middle, from the top when it is high. */
export function placeViewer(tiles: readonly TileSpec[], room: Size): { tiles: TileBox[]; width: number; height: number } {
  const headerHeight = tiles.length > 1 ? METRICS.tileHeader : 0;
  const row = tiles.reduce((sum, { width }) => sum + width, METRICS.tileGap * (tiles.length - 1));
  const beside = row + MARGIN * 2 <= room.width;
  let x = Math.max(0, Math.floor((room.width - row) / 2));
  let y = MARGIN;
  const boxes = tiles.map((spec): TileBox => {
    const pageHeight = spec.place?.height ?? clampTileHeight(undefined);
    const height = headerHeight + pageHeight;
    const box = beside
      ? { spec, x, y: Math.max(MARGIN, Math.floor((room.height - height) / 2)), width: spec.width, height, headerHeight, pageHeight }
      : { spec, x: Math.max(0, Math.floor((room.width - spec.width) / 2)), y, width: spec.width, height, headerHeight, pageHeight };
    x += spec.width + METRICS.tileGap;
    y += height + METRICS.tileGap;
    return box;
  });
  return {
    tiles: boxes,
    width: Math.max(0, ...boxes.map((box) => box.x + box.width)),
    height: Math.max(0, ...boxes.map((box) => box.y + box.height + MARGIN)),
  };
}

export interface SmallPicture { scale: number; height: number; up: number; radius: string }

/** The small picture of a place in the list: its close-up from `start`, under the round upper corners of its window. */
export function smallPicture({ close, start = 0, corners = 0 }: PluginPlace, width: number, highest: number): SmallPicture {
  const scale = width / close.width;
  return {
    scale, height: Math.min(highest, Math.round(close.height * scale)),
    up: Math.min(start, Math.max(0, close.height - highest / scale)),
    radius: `${corners}px ${corners}px 0 0`,
  };
}
