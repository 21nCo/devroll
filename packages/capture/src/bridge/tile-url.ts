/** A slot or variant name as the variants registry reads it from the `iterbar` URL parameter. */
const VARIANT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** The query parameter the variants registry reads: `iterbar=slot:variant,slot:variant`. */
const VARIANTS_PARAMETER = "iterbar";
/** Marks a page as a tile, so tools that add their own UI to a page leave it out. */
export const TILE_PARAMETER = "designplane";

export interface TileUrlOptions {
  /** The origin of the dev server that renders the tile, such as `http://localhost:5173`. */
  readonly origin: string;
  /** The path on that server, starting with `/`; it may carry its own query. */
  readonly urlPath: string;
  /** The variant each slot of the page shows, by slot name. Name every slot, so no tile falls back to a stored choice. */
  readonly variants: Readonly<Record<string, string>>;
  /** This tile's secret, which every bridge message repeats. */
  readonly nonce: string;
  /** The origin of the page that frames the tile; the tile posts only to it. */
  readonly parentOrigin: string;
}

/** The name of a query entry (`name=value`), or `null` when it does not decode. */
function parameterName(entry: string): string | null {
  try {
    return decodeURIComponent(entry.split("=", 1)[0]!.replaceAll("+", " "));
  } catch {
    return null;
  }
}

/**
 * The URL a tile's iframe loads: `<origin><urlPath>?iterbar=<slot>:<variant>,…&designplane=1#dp=<nonce>&parent=<origin>`.
 * Other query parameters of `urlPath` are kept as written; its own `iterbar` and `designplane` parameters and its
 * fragment are replaced. Throws for a path that leaves the origin or a slot or variant name the registry would not read.
 */
export function tileUrl(options: TileUrlOptions): string {
  const { origin, urlPath, variants, nonce, parentOrigin } = options;
  const base = new URL(origin);
  if (!urlPath.startsWith("/") || urlPath.startsWith("//") || urlPath.includes("\\")) {
    throw new TypeError(`A tile path must start with one "/": ${JSON.stringify(urlPath)}`);
  }
  const url = new URL(urlPath, base);
  if (url.origin !== base.origin) throw new TypeError(`The tile path leaves ${base.origin}: ${JSON.stringify(urlPath)}`);

  const selections = Object.entries(variants).map(([slot, variant]) => {
    if (!VARIANT_NAME.test(slot) || !VARIANT_NAME.test(variant)) {
      throw new TypeError(`Not a slot and variant name: ${JSON.stringify(`${slot}:${variant}`)}`);
    }
    return `${slot}:${variant}`;
  });
  const kept = url.search.slice(1).split("&").filter((entry) => {
    const name = entry === "" ? "" : parameterName(entry);
    return name !== "" && name !== VARIANTS_PARAMETER && name !== TILE_PARAMETER;
  });
  if (selections.length > 0) kept.push(`${VARIANTS_PARAMETER}=${selections.join(",")}`);
  kept.push(`${TILE_PARAMETER}=1`);
  url.search = kept.join("&");
  url.hash = `dp=${encodeURIComponent(nonce)}&parent=${encodeURIComponent(parentOrigin)}`;
  return url.href;
}

/** What a tile's page reads from its own URL fragment. */
export interface TileFragment {
  readonly nonce: string;
  /** The origin of the page that frames the tile. */
  readonly parentOrigin: string;
}

/** Reads `#dp=<nonce>&parent=<origin>`; `null` when either is missing or the parent is not an http(s) origin. */
export function readTileFragment(hash: string): TileFragment | null {
  const fields = new URLSearchParams(hash.replace(/^#/, ""));
  const nonce = fields.get("dp");
  const parent = fields.get("parent");
  if (!nonce || !parent) return null;
  try {
    const url = new URL(parent);
    return /^https?:$/.test(url.protocol) && url.origin === parent ? { nonce, parentOrigin: parent } : null;
  } catch {
    return null;
  }
}
