/**
 * The plugin interface, number 1. It is experimental: it may change without notice.
 * A plugin is files only: one `plugin.json` and one HTML page for each place. `assets.json` in the project's frames
 * directory says which brands and pictures the project has. Browser-safe (zod only).
 */
import { z } from "zod";
import { controlCharacter, invalidFileMessage } from "./messages.js";

export const PLUGIN_INTERFACE = 1;
export const PLUGIN_FILE_NAME = "plugin.json";
export const ASSETS_FILE_NAME = "assets.json";

/** The icons a scene or a place may name. None of them stands for a company. */
export const PLUGIN_ICONS = ["profile", "post", "phone", "chat", "work", "message", "rooms", "code", "browser", "search", "apps"] as const;
/** The texts a brand has of its own. */
export const BRAND_TEXTS = ["name", "handle", "domain", "title", "description", "about", "language", "owner", "repository"] as const;
/** The gaps for a text a page may have: the brand's own texts, and those that follow from them. */
export const TEXT_GAPS = [...BRAND_TEXTS, "letter", "address", "site", "post"] as const;
export type BrandText = (typeof BRAND_TEXTS)[number];
export type TextGap = (typeof TEXT_GAPS)[number];

const LARGEST_SIDE = 16_384;
const TEXT_LENGTH = 400;
const isBrandText = (name: string): name is BrandText => (BRAND_TEXTS as readonly string[]).includes(name);

/** A text without control characters that matches `pattern`; `expected` says in words what that is. */
const text = (max: number, pattern = /\S/u, expected = "a text that is not empty") => z.string().max(max).superRefine((value, context) => {
  const control = controlCharacter(value);
  if (control !== null) context.addIssue({ code: "custom", message: `Expected a text without control characters, found ${control}` });
  else if (!pattern.test(value)) context.addIssue({ code: "custom", message: `Expected ${expected}` });
});

const id = text(64, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, "small letters, digits and single hyphens");
const title = text(80);
const side = z.number().int().min(1).max(LARGEST_SIDE);
const size = z.strictObject({ width: side, height: side });
const icon = z.enum(PLUGIN_ICONS);
export const colorSchema = text(40, /^#(?:[\da-f]{3}|[\da-f]{6})$/i, "a colour as #rgb or #rrggbb");

/** Adds an issue at every entry whose `key` stood before in the list. */
function refuseTwice<T>(entries: readonly T[], key: (entry: T) => string, at: (index: number) => PropertyKey[], context: z.RefinementCtx): void {
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const value = key(entry);
    if (seen.has(value)) context.addIssue({ code: "custom", path: at(index), message: `Expected a name of its own, ${JSON.stringify(value)} stands twice` });
    seen.add(value);
  });
}
const ids = z.array(id).superRefine((list, context) => refuseTwice(list, (entry) => entry, (index) => [index], context));

/** A part of an asset: `cut` away, `cover`ed by something else, or to `keep` words inside. In pixels of the file. */
const markSchema = z.strictObject({
  label: title,
  kind: z.enum(["cut", "cover", "keep"]),
  x: z.number().int().min(0).max(LARGEST_SIDE),
  y: z.number().int().min(0).max(LARGEST_SIDE),
  width: side,
  height: side,
  radius: z.number().int().min(0).max(LARGEST_SIDE).optional(),
});

const exportSchema = z.strictObject({
  name: text(80, /^[a-z0-9][\w-]*(?:\.[\w-]+)*\.(?:png|jpg|svg|ico)$/i, "a file name without a path that ends in .png, .jpg, .svg or .ico"),
  width: side,
  height: side,
  note: title.optional(),
}).superRefine(({ name, width, height }, context) => {
  if (/\.ico$/i.test(name) && Math.max(width, height) > 256) {
    context.addIssue({ code: "custom", message: "An ICO export can be at most 256 pixels on either side." });
  }
});

/** Fixed words with gaps for the brand's own texts, such as `Notes by {{name}}`. */
const words = text(TEXT_LENGTH).superRefine((value, context) => {
  const rest = value.replace(/\{\{(\w+)\}\}/g, (gap, name: string) => (isBrandText(name) ? "" : gap));
  if (/\{\{|\}\}/.test(rest)) context.addIssue({ code: "custom", message: `Expected only gaps for ${BRAND_TEXTS.join(", ")}` });
});

export const pluginAssetTypeSchema = z.strictObject({
  id,
  title,
  ...size.shape,
  /** While an asset of this type is looked at, it fills the gaps of these types. */
  standsFor: ids.min(1).optional(),
  /** Texts and colour that count while this type is looked at. */
  texts: z.partialRecord(z.enum(TEXT_GAPS), words).optional(),
  color: colorSchema.optional(),
  marks: z.array(markSchema).optional(),
  exports: z.array(exportSchema).min(1),
});

export const pluginSceneSchema = z.strictObject({ id, title: title.optional(), icon: icon.optional() });

export const pluginPlaceSchema = z.strictObject({
  id,
  title,
  page: text(200, /^[a-z0-9][\w-]*(?:\/[a-z0-9][\w-]*)*\.html$/i, "an .html file inside the plugin's folder"),
  scene: id,
  icon,
  /** The whole window, and the close-up in the viewer's list. */
  whole: size,
  close: size,
  /** Where the small picture in the viewer's list starts on the close-up, in pixels from the top. */
  start: z.number().int().min(0).max(LARGEST_SIDE).optional(),
  /** Corner radius of the window itself. */
  corners: z.number().int().min(0).max(LARGEST_SIDE).optional(),
  sentence: text(TEXT_LENGTH),
  /** What goes wrong here. With `theme` it counts only for an asset that has a light and a dark file. */
  finding: z.strictObject({ text: text(TEXT_LENGTH), assets: ids.min(1), theme: z.enum(["light", "dark"]).optional() }).optional(),
  marks: z.record(id, z.array(markSchema).min(1)).optional(),
  /** Every asset type that can be seen here. */
  shows: ids.min(1),
  /** The asset types whose list in the viewer has this place, each with its number in that list. */
  viewer: z.record(id, z.number().int().min(1).max(1000)),
  /** The asset types that show their light file also in dark. */
  light: ids.optional(),
});

/** `plugin.json`. The interface is experimental and may change without notice. */
export const pluginFileSchema = z.strictObject({
  interface: z.literal(PLUGIN_INTERFACE),
  name: id,
  title,
  version: text(40, /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/, "a version such as 1.0.0"),
  /** Says that the plugin is not affiliated with the companies it names. */
  note: text(TEXT_LENGTH),
  assets: z.array(pluginAssetTypeSchema).min(1),
  scenes: z.array(pluginSceneSchema).min(1),
  places: z.array(pluginPlaceSchema).min(1),
}).superRefine((plugin, context) => {
  const types = new Set(plugin.assets.map((type) => type.id));
  const scenes = new Set(plugin.scenes.map((scene) => scene.id));
  const refuse = (path: PropertyKey[], message: string) => context.addIssue({ code: "custom", path, message });
  const knownType = (type: string, path: PropertyKey[]) => {
    if (!types.has(type)) refuse(path, `Expected an asset type of this plugin, ${JSON.stringify(type)} is none`);
    return types.has(type);
  };

  refuseTwice(plugin.assets, (type) => type.id, (index) => ["assets", index, "id"], context);
  refuseTwice(plugin.scenes, (scene) => scene.id, (index) => ["scenes", index, "id"], context);
  refuseTwice(plugin.places, (place) => place.id, (index) => ["places", index, "id"], context);
  // A file system may take `Post.html` and `post.html` for one file.
  refuseTwice(plugin.places, (place) => place.page.toLowerCase(), (index) => ["places", index, "page"], context);
  const files = plugin.assets.flatMap((type, asset) => type.exports.map(({ name }, index) => ({ name: name.toLowerCase(), path: ["assets", asset, "exports", index, "name"] })));
  refuseTwice(files, ({ name }) => name, (index) => files[index]!.path, context);

  plugin.assets.forEach((type, index) => type.standsFor?.forEach((other, at) => {
    const path = ["assets", index, "standsFor", at];
    if (knownType(other, path) && other === type.id) refuse(path, "Expected another asset type than this one");
  }));

  const numbers = new Map<string, string>();
  plugin.places.forEach((place, index) => {
    const at = (...path: PropertyKey[]) => ["places", index, ...path];
    if (!scenes.has(place.scene)) refuse(at("scene"), `Expected a scene of this plugin, ${JSON.stringify(place.scene)} is none`);
    if (place.start !== undefined && place.start >= place.close.height) refuse(at("start"), `Expected less than the height of the close-up, ${place.close.height}`);
    place.shows.forEach((type, position) => knownType(type, at("shows", position)));
    const seen = (type: string, path: PropertyKey[]) => {
      if (knownType(type, path) && !place.shows.includes(type)) refuse(path, `Expected an asset type that stands in "shows" of this place, ${JSON.stringify(type)} does not`);
    };
    place.finding?.assets.forEach((type, position) => seen(type, at("finding", "assets", position)));
    place.light?.forEach((type, position) => seen(type, at("light", position)));
    for (const type of Object.keys(place.marks ?? {})) seen(type, at("marks", type));
    for (const [type, number] of Object.entries(place.viewer)) {
      seen(type, at("viewer", type));
      const key = `${type} ${number}`;
      const other = numbers.get(key);
      if (other !== undefined) refuse(at("viewer", type), `Expected a number of its own, ${JSON.stringify(other)} has ${number} in this list too`);
      else numbers.set(key, place.id);
    }
  });
});

const picturePath = text(400, /^(?![/\\])(?![a-z][a-z\d+.-]*:)(?!(?:.*[/\\])?\.\.(?:[/\\]|$))[^?#]*[^?#/\\]$/i, "a path inside the project, relative to its root, without an address");
/** One picture, or one for light and one for dark. */
export const assetFileSchema = z.union([picturePath, z.strictObject({ light: picturePath, dark: picturePath })], {
  error: "Expected a path inside the project, or { light, dark } with one each",
});
/** One file, or several versions by name to choose from. The first counts until another is looked at. */
export const assetSchema = z.union([assetFileSchema, z.strictObject({
  versions: z.record(title, assetFileSchema).refine((versions) => Object.keys(versions).length > 0, "Expected at least one version, each under its name"),
})], {
  error: "Expected a path inside the project, { light, dark } with one each, or { versions } with one of these under each name",
});

export const brandSchema = z.strictObject({
  id,
  name: title,
  handle: text(80).optional(),
  domain: text(253, /^[^\s/:?#@]+$/, "a domain such as name.example").optional(),
  title: text(TEXT_LENGTH).optional(),
  description: text(TEXT_LENGTH).optional(),
  /** One line that says what the project is. */
  about: text(TEXT_LENGTH).optional(),
  /** The programming language. */
  language: title.optional(),
  /** Owner and name of the repository. */
  owner: title.optional(),
  repository: title.optional(),
  color: colorSchema,
  /** By asset type. A type that is not here is a picture the brand lacks. */
  assets: z.record(id, assetSchema),
});

/** `assets.json` in the frames directory. A person or an agent writes it; Designplane only reads it. */
export const assetsFileSchema = z.strictObject({
  brands: z.array(brandSchema).min(1).superRefine((brands, context) => refuseTwice(brands, (brand) => brand.id, (index) => [index, "id"], context)),
});

export type PluginIcon = (typeof PLUGIN_ICONS)[number];
export type PluginMark = z.infer<typeof markSchema>;
export type PluginExport = z.infer<typeof exportSchema>;
export type PluginAssetType = z.infer<typeof pluginAssetTypeSchema>;
export type PluginPlace = z.infer<typeof pluginPlaceSchema>;
export type PluginFile = z.infer<typeof pluginFileSchema>;
export type AssetFile = z.infer<typeof assetFileSchema>;
export type Asset = z.infer<typeof assetSchema>;
export type Brand = z.infer<typeof brandSchema>;
export type AssetsFile = z.infer<typeof assetsFileSchema>;

export type PluginRead =
  | { readonly status: "ok"; readonly plugin: PluginFile }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly message: string };
export type AssetsRead =
  | { readonly status: "ok"; readonly assets: AssetsFile }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly message: string };

function parseJson(source: string): { readonly json: unknown } | null {
  try {
    return { json: JSON.parse(source) };
  } catch {
    return null;
  }
}

/** Reads the text of a `plugin.json`. */
export function parsePluginFile(source: string): Exclude<PluginRead, { status: "missing" }> {
  const parsed = parseJson(source);
  if (!parsed) return { status: "invalid", message: `${PLUGIN_FILE_NAME} is not valid JSON.` };
  const number = (parsed.json as { interface?: unknown } | null)?.interface;
  if (typeof number === "number" && number !== PLUGIN_INTERFACE) {
    return { status: "invalid", message: `${PLUGIN_FILE_NAME}: interface: this plugin is written for interface ${number}. This Designplane has the experimental interface ${PLUGIN_INTERFACE}.` };
  }
  const plugin = pluginFileSchema.safeParse(parsed.json);
  return plugin.success ? { status: "ok", plugin: plugin.data } : { status: "invalid", message: invalidFileMessage(PLUGIN_FILE_NAME, plugin.error) };
}

/** Reads the text of an `assets.json`. Links that lead out of the project are not seen here; `readAssetsFile` does. */
export function parseAssetsFile(source: string): Exclude<AssetsRead, { status: "missing" }> {
  const parsed = parseJson(source);
  if (!parsed) return { status: "invalid", message: `${ASSETS_FILE_NAME} is not valid JSON.` };
  const assets = assetsFileSchema.safeParse(parsed.json);
  return assets.success ? { status: "ok", assets: assets.data } : { status: "invalid", message: invalidFileMessage(ASSETS_FILE_NAME, assets.error) };
}

export interface PluginScene {
  readonly id: string;
  readonly title: string;
  readonly icon: PluginIcon;
  readonly places: readonly PluginPlace[];
}

const joined = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * The scenes that have places, in the plugin's order. A scene without a title is named after its places, and one
 * without an icon, or with one place left, has the icon of its first place.
 */
export function pluginScenes(plugin: PluginFile): PluginScene[] {
  return plugin.scenes.flatMap((scene) => {
    const places = plugin.places.filter((place) => place.scene === scene.id);
    const [first] = places;
    if (!first) return [];
    return [{ id: scene.id, title: scene.title ?? joined(places.map((place) => place.title)), icon: places.length === 1 ? first.icon : scene.icon ?? first.icon, places }];
  });
}

/** The asset type a place is about: the first, in the plugin's order, that its viewer names and the brand has. */
export function placeAsset(plugin: PluginFile, place: PluginPlace, brand: Brand): string | null {
  return plugin.assets.find(({ id }) => Object.hasOwn(place.viewer, id) && Object.hasOwn(brand.assets, id))?.id ?? null;
}

const versionsOf = (asset: Asset | undefined) => (typeof asset === "object" && "versions" in asset ? asset.versions : null);
/** The names of an asset's versions, in the file's order. None for an asset that is one file. */
export const assetVersions = (asset: Asset | undefined): string[] => Object.keys(versionsOf(asset) ?? {});

/** The file of an asset, in the version that is asked for. A version it does not have gives the first. */
export function assetFile(brand: Brand, type: string, version?: string): AssetFile | undefined {
  const asset = Object.hasOwn(brand.assets, type) ? brand.assets[type] : undefined;
  const versions = versionsOf(asset);
  if (versions === null) return asset as AssetFile | undefined;
  return version !== undefined && Object.hasOwn(versions, version) ? versions[version] : Object.values(versions)[0];
}

/** Definitions belong to plugins. Without a plugin, the first definition is the default for a single asset. */
export function assetDefinitions(plugins: readonly { plugin: PluginFile }[], owner?: string) {
  return plugins.filter(({ plugin }) => owner === undefined || plugin.name === owner)
    .flatMap(({ plugin }) => plugin.assets.map((type) => ({ plugin: plugin.name, type })));
}

export const assetPictureSchema = z.object({ type: id, path: picturePath, theme: z.enum(["light", "dark"]), version: title.nullable() });

/** The exact picture drawn, including which version fallback and colours were used. */
export function assetPicture(brand: Brand, type: string, theme: "light" | "dark", wanted?: string): z.infer<typeof assetPictureSchema> | null {
  const versions = assetVersions(brand.assets[type]);
  const version = wanted !== undefined && versions.includes(wanted) ? wanted : versions[0] ?? null;
  const file = assetFile(brand, type, version ?? undefined);
  return file === undefined ? null : { type, path: typeof file === "string" ? file : file[theme], theme, version };
}

/** Every file of an asset with the field it stands in, such as `assets.badge.dark`. */
export function assetFilePaths(brand: Brand): { readonly field: string; readonly path: string }[] {
  const paths = (field: string, file: AssetFile) =>
    typeof file === "string" ? [{ field, path: file }] : [{ field: `${field}.light`, path: file.light }, { field: `${field}.dark`, path: file.dark }];
  return Object.entries(brand.assets).flatMap(([type, asset]) => {
    const versions = versionsOf(asset);
    if (versions === null) return paths(`assets.${type}`, asset as AssetFile);
    return Object.entries(versions).flatMap(([name, file]) => paths(`assets.${type}.versions[${JSON.stringify(name)}]`, file));
  });
}
