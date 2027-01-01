/** Where a place or a single asset is on the project's dev server. */
import { z } from "zod";

/** Followed by the plugin's name and the place's id. */
export const PLACE_ROUTE_PREFIX = "/__designplane/place/";

/** `<asset type>:<name>`, once for each asset that is shown in another version than its first. */
const VERSION_PARAMETER = "version";
const id = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const viewSchema = z.object({
  brand: id,
  /** The asset type that is looked at. */
  asset: id,
  theme: z.enum(["light", "dark"]),
  size: z.enum(["whole", "close"]),
  versions: z.record(id, z.string().min(1).max(80)).optional(),
});
const addressSchema = viewSchema.extend({ plugin: id, place: id });
export type PlaceAddress = z.infer<typeof addressSchema>;

/** Followed by the plugin's name and the id of one of its asset types. */
export const ASSET_ROUTE_PREFIX = "/__designplane/asset/";
const assetViewSchema = viewSchema.pick({ brand: true, theme: true, versions: true });
const assetAddressSchema = assetViewSchema.extend({ plugin: id, asset: id });
/** One picture of a brand by itself, at the size its type has. */
export type AssetAddress = z.infer<typeof assetAddressSchema>;

/** The parameter that asks for the plugin's own page, which the page at the plain address shows in a frame. */
const INNER_PARAMETER = "inner";

function query(view: Record<string, string>, versions: Record<string, string> = {}): string {
  const chosen = Object.entries(versions).map(([type, name]) => [VERSION_PARAMETER, `${type}:${name}`]);
  return String(new URLSearchParams([...Object.entries(view), ...chosen]));
}

/** The parameters of an address. A version is read into its asset type and its name. */
function readQuery(parameters: URLSearchParams, names: readonly string[]): Record<string, unknown> {
  const versions = parameters.getAll(VERSION_PARAMETER).map((each) => [each.split(":", 1)[0]!, each.slice(each.indexOf(":") + 1)]);
  return { ...Object.fromEntries(names.map((name) => [name, parameters.get(name)])), ...(versions.length > 0 ? { versions: Object.fromEntries(versions) as unknown } : {}) };
}

/** The path of a place with its brand, asset type, colours and size, below the dev server's `base`. */
export function placeUrlPath({ plugin, place, ...rest }: PlaceAddress): string {
  const { versions, ...view } = viewSchema.parse(rest);
  return `${PLACE_ROUTE_PREFIX}${plugin}/${place}?${query(view, versions)}`;
}

/** The path of one asset by itself, below the dev server's `base`. */
export function assetUrlPath({ plugin, asset, ...rest }: AssetAddress): string {
  const { versions, ...view } = assetViewSchema.parse(rest);
  return `${ASSET_ROUTE_PREFIX}${plugin}/${asset}?${query(view, versions)}`;
}

/** The address of the page inside the page at `path`, a `placeUrlPath` or an `assetUrlPath`. */
const innerUrlPath = (path: string) => `${path}&${INNER_PARAMETER}=1`;
/** The address of the plugin's own page inside the page at `placeUrlPath(address)`. */
export const innerPlaceUrlPath = (address: PlaceAddress): string => innerUrlPath(placeUrlPath(address));
export const innerAssetUrlPath = (address: AssetAddress): string => innerUrlPath(assetUrlPath(address));

/** The two names after `prefix` and the parameters of a request; null for a path that does not start with it. */
function readRoute(url: string, prefix: string): { readonly names: readonly [string | undefined, string | undefined]; readonly whole: boolean; readonly parameters: URLSearchParams } | null {
  const [path = "", query = ""] = url.split("#", 1)[0]!.split(/\?(.*)/s, 2);
  if (!path.startsWith(prefix)) return null;
  const [first, second, ...rest] = path.slice(prefix.length).split("/");
  return { names: [first, second], whole: rest.length === 0, parameters: new URLSearchParams(query) };
}

/**
 * The place a request names: `null` for a path that is no place route, and `address: null` for one that names a
 * plugin, brand, asset, colours or size in a way none can have.
 */
export function readPlaceUrl(url: string): { readonly address: PlaceAddress | null; readonly inner: boolean } | null {
  const route = readRoute(url, PLACE_ROUTE_PREFIX);
  if (route === null) return null;
  const { names: [plugin, place], parameters } = route;
  const address = addressSchema.safeParse({ plugin, place, ...readQuery(parameters, ["brand", "asset", "theme", "size"]) });
  return { address: address.success && route.whole ? address.data : null, inner: parameters.has(INNER_PARAMETER) };
}

/** The asset a request names, in the same way. */
export function readAssetUrl(url: string): { readonly address: AssetAddress | null; readonly inner: boolean } | null {
  const route = readRoute(url, ASSET_ROUTE_PREFIX);
  if (route === null) return null;
  const { names: [plugin, asset], parameters } = route;
  const address = assetAddressSchema.safeParse({ plugin, asset, ...readQuery(parameters, ["brand", "theme"]) });
  return { address: address.success && route.whole ? address.data : null, inner: parameters.has(INNER_PARAMETER) };
}
