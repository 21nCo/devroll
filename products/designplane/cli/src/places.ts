/** What the tools say about a project's places and assets, and where the picture of one is taken. */
import {
  ASSETS_FILE_NAME, assetUrlPath, assetVersions, placeAsset, placeUrlPath, type Brand, type PlacesInfo, type PluginAssetType, type PluginFile, type PluginPlace, type ScreenshotRequest,
} from "@designplane/core";
import { DaemonHttpError, invalidRequest } from "@devroll/local-daemon";
import type { ScreenshotInput } from "./daemon/screenshots.js";

const placeId = (plugin: PluginFile, place: PluginPlace, brand: Brand) => `place:${plugin.name}/${place.id}/${brand.id}`;
const assetId = (plugin: PluginFile, type: PluginAssetType, brand: Brand) => `asset:${plugin.name}/${type.id}/${brand.id}`;
export const isPlaceId = (id: string): boolean => /^(?:place|asset):/.test(id);

const placesOf = ({ plugins, brands }: PlacesInfo) => plugins.flatMap(({ plugin }) => brands.flatMap(({ brand }) => plugin.places
  .filter(({ shows }) => shows.some((type) => Object.hasOwn(brand.assets, type)))
  .map((place) => ({ id: placeId(plugin, place, brand), plugin, place, brand }))));
const assetsOf = ({ plugins, brands }: PlacesInfo) => plugins.flatMap(({ plugin }) => brands.flatMap(({ brand }) => plugin.assets
  .filter(({ id }) => Object.hasOwn(brand.assets, id))
  .map((type) => ({ id: assetId(plugin, type, brand), plugin, type, brand }))));

/** The part of `list_frames` about plugins: their asset types and places, and every asset with the places it is in. */
export function listPlaces(info: PlacesInfo, framesDirectory: string) {
  return {
    assetsFile: `${framesDirectory}/${ASSETS_FILE_NAME}`,
    plugins: info.plugins.map(({ plugin }) => ({
      name: plugin.name, title: plugin.title,
      assetTypes: plugin.assets.map(({ id, title, width, height, standsFor }) => ({ id, title, width, height, ...(standsFor ? { standsFor } : {}) })),
      places: plugin.places.map(({ id, title, whole, close, shows }) => ({ id, title, whole, close, shows })),
    })),
    assets: assetsOf(info).map(({ id, plugin, type, brand }) => ({
      id, brand: brand.id, type: type.id, width: type.width, height: type.height, versions: assetVersions(brand.assets[type.id]),
      shows: plugin.places.filter(({ shows }) => shows.includes(type.id)).map((place) => placeId(plugin, place, brand)),
      viewer: plugin.places.filter(({ viewer }) => Object.hasOwn(viewer, type.id)).sort((one, other) => one.viewer[type.id]! - other.viewer[type.id]!).map((place) => placeId(plugin, place, brand)),
    })),
    placeProblems: info.problems,
  };
}

/** Says that `id` is not there, and what is. */
function unknown(info: PlacesInfo, kind: "place" | "asset", id: string, existing: readonly string[]): DaemonHttpError {
  const rest = existing.length > 0
    ? `These exist: ${existing.join(", ")}.`
    : ["None exists.", info.plugins.length === 0 ? "No plugin is on for this project, and only a person can add one." : "", ...info.problems.map(({ message }) => message)].filter(Boolean).join(" ");
  return new DaemonHttpError(404, "not_found", `There is no ${kind} ${JSON.stringify(id)}. ${rest}`);
}

/** The page and the exact size of the place or the asset a request names. What is not there is refused with a list of what is. */
export function placePicture(info: PlacesInfo, request: ScreenshotRequest): { readonly urlPath: string; readonly exact: NonNullable<ScreenshotInput["exact"]> } {
  if (request.widths || request.variants) throw invalidRequest("A place or an asset has a size of its own: leave out widths and variants. Its versions go into versions");
  const { theme = "light", size = "whole", versions } = request;
  const checkVersions = (brand: Brand) => {
    for (const [type, version] of Object.entries(versions ?? {})) {
      const names = Object.hasOwn(brand.assets, type) ? assetVersions(brand.assets[type]) : [];
      if (!names.includes(version)) throw invalidRequest(`${brand.name} has no version ${JSON.stringify(version)} of ${JSON.stringify(type)}. ${names.length > 0 ? `It has: ${names.join(", ")}` : "That asset has no versions"}.`);
    }
  };

  if (request.id.startsWith("asset:")) {
    if (request.size || request.asset || request.note) throw invalidRequest("size, asset and note belong to a place");
    const assets = assetsOf(info);
    const found = assets.find(({ id }) => id === request.id);
    if (!found) throw unknown(info, "asset", request.id, assets.map(({ id }) => id));
    const { plugin, type, brand } = found;
    checkVersions(brand);
    return { urlPath: assetUrlPath({ plugin: plugin.name, asset: type.id, brand: brand.id, theme, versions }), exact: { width: type.width, height: type.height, note: null } };
  }

  const places = placesOf(info);
  const found = places.find(({ id }) => id === request.id);
  if (!found) throw unknown(info, "place", request.id, places.map(({ id }) => id));
  const { plugin, place, brand } = found;
  const seen = place.shows.filter((type) => Object.hasOwn(brand.assets, type));
  const asset = request.asset ?? placeAsset(plugin, place, brand) ?? seen[0]!;
  if (!seen.includes(asset)) throw invalidRequest(`${place.title} shows no ${JSON.stringify(asset)} of ${brand.name}. It shows: ${seen.join(", ")}.`);
  checkVersions(brand);
  return {
    urlPath: placeUrlPath({ plugin: plugin.name, place: place.id, brand: brand.id, asset, theme, size, versions }),
    exact: { ...(size === "close" ? place.close : place.whole), note: request.note ? plugin.note : null },
  };
}
