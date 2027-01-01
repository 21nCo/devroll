import { assetFile, assetUrlPath, placeAsset, pluginScenes, type Brand, type PlacesInfo, type PluginAssetType, type PluginFile, type PluginMark } from "@designplane/core";
import { boardRows, isSmallAsset, METRICS, tileId, type FramePlan, type GroupPlan, type TileSpec } from "../canvas/layout";
import { boardMarks } from "./marks";
import { placeTile, PLACE_THEMES, type PlaceTheme } from "./tiles";
import { versionsToAsk, type VersionChoice } from "./versions";

export type PlaceThemeChoice = PlaceTheme | "both";
export const themesOf = (choice: PlaceThemeChoice): readonly PlaceTheme[] => choice === "both" ? PLACE_THEMES : [choice];

const block = { frame: null, route: null, screen: null, move: null, variantSlot: null, moreCount: 0 };

function scenesOf(plugin: PluginFile, brand: Brand, theme: PlaceThemeChoice, revision: string, choice: VersionChoice): FramePlan[] {
  const eligible = new Map(plugin.places.flatMap((place) => {
    const asset = placeAsset(plugin, place, brand);
    return asset === null ? [] : [[place.id, asset] as const];
  }));
  return pluginScenes({ ...plugin, places: plugin.places.filter(({ id }) => eligible.has(id)) }).map((scene) => ({
    ...block,
    sourceId: `scene:${plugin.name}/${scene.id}/${brand.id}`,
    place: { title: scene.title },
    scene: { icon: scene.icon },
    rows: themesOf(theme).map((each) => scene.places.map((place) => placeTile(plugin, place, brand, eligible.get(place.id)!, each, revision, choice))),
  }));
}

function assetTiles(plugin: PluginFile, type: PluginAssetType, brand: Brand, theme: PlaceThemeChoice, revision: string, choice: VersionChoice, marks: readonly PluginMark[]): TileSpec[] {
  const sourceId = `asset:${plugin.name}/${type.id}/${brand.id}`;
  const versions = versionsToAsk(brand, [type.id], choice);
  const file = assetFile(brand, type.id, versions[type.id]);
  if (file === undefined) return [];
  const show = typeof file === "string" && theme === "both" ? ["light"] as const : themesOf(theme);
  return show.map((each) => {
    const name = typeof file === "string" ? type.title : `${type.title} · ${each === "dark" ? "Dark" : "Light"}`;
    return {
      id: tileId(sourceId, type.width, each), kind: "asset", sourceId, frameId: null, filePath: null,
      name, width: type.width, variants: {}, variantLabel: null, labelWidth: type.title.length * 8 + 16,
      urlPath: assetUrlPath({ plugin: plugin.name, asset: type.id, brand: brand.id, theme: each, versions }),
      asset: { title: type.title, plugin: plugin.name, brand: brand.id, type: type.id, theme: each, height: type.height, revision, ...(marks.length > 0 ? { marks } : {}) },
    };
  });
}

/** With `showMarks` each asset on the board has its marks. Only the plugins provide scene and asset types. Ordinary canvas groups come from the existing page plan. */
export function placeGroups({ plugins, brands }: PlacesInfo, theme: PlaceThemeChoice, choice: VersionChoice = {}, showMarks = false): GroupPlan[] {
  return brands.flatMap(({ brand, revision: brandRevision }) => {
    const scenes: FramePlan[] = [];
    const assets: TileSpec[] = [];
    const smallWithGuides: TileSpec[] = [];
    const notices = new Set<string>();
    for (const { plugin, revision: pluginRevision } of plugins) {
      const revision = `${pluginRevision} ${brandRevision}`;
      const shown = scenesOf(plugin, brand, theme, revision, choice);
      scenes.push(...shown);
      if (shown.length > 0) notices.add(plugin.note);
      for (const type of plugin.assets) {
        if (!Object.hasOwn(brand.assets, type.id)) continue;
        const marks = boardMarks(plugin, type.id);
        const board = isSmallAsset(type.width) && marks.length > 0 ? smallWithGuides : assets;
        board.push(...assetTiles(plugin, type, brand, theme, revision, choice, showMarks ? marks : []));
      }
    }
    // A small asset may be narrower than its label. Show these after the larger pictures.
    assets.push(...smallWithGuides);
    if (assets.length === 0) return [];
    const widths = scenes.flatMap(({ rows }) => rows.map((row) =>
      row.reduce((width, tile) => width + tile.width, METRICS.tileGap * (row.length - 1))));
    const widest = Math.max(...widths, ...assets.map(({ width }) => width));
    const board: FramePlan = {
      ...block, sourceId: `board:${brand.id}`, place: { title: "Assets" }, board: true, rows: boardRows(assets, widest),
    };
    return [{
      id: `brand:${brand.id}`, title: brand.name, brand: { id: brand.id, color: brand.color, notices: [...notices] },
      frames: [...scenes, board],
    }];
  });
}
