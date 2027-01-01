/** Fills a place's page with the project's texts, pictures and colour: as plain text and as data only. */
import { escapeHtml } from "./html.js";
import { readPluginPage, PluginPageError, type PluginPage } from "./page.js";
import { assetPicture, assetPictureSchema, BRAND_TEXTS, colorSchema, type Brand, type BrandText, type PluginFile, type PluginPlace, type TextGap } from "./schema.js";

/** Stands in the gap of a picture the brand lacks: one see-through pixel. */
export const NO_PICTURE = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const PICTURE_ADDRESS = /^data:image\/[a-z\d.+-]+;base64,[A-Za-z\d+/]*={0,2}$/;

export type PlaceSize = "whole" | "close";
export type PlaceTheme = "light" | "dark";

export interface FillRequest {
  readonly plugin: PluginFile;
  readonly place: PluginPlace;
  /** The page as it stands in the plugin's folder. */
  readonly html: string;
  readonly brand: Brand;
  /** The asset type that is looked at. */
  readonly shown: string;
  readonly theme: PlaceTheme;
  readonly size: PlaceSize;
  /** By asset type, the version that is looked at. */
  readonly versions?: Readonly<Record<string, string>>;
}

const plainText = (text: string) => escapeHtml(text).replaceAll("{", "&#123;");
/** The first letter as a person sees it: one with its accents, or a whole emoji. */
const firstLetter = (name: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(name.trim())][0]?.segment ?? "";

/** The text of every gap while an asset of the type `shown` is looked at. */
export function placeTexts(plugin: PluginFile, brand: Brand, shown: string): Record<TextGap, string> {
  const own = Object.fromEntries(BRAND_TEXTS.map((name) => [name, brand[name] ?? ""])) as Record<BrandText, string>;
  const texts: Record<TextGap, string> = { ...own, letter: firstLetter(own.name), address: own.domain && `https://${own.domain}`, site: own.name, post: own.about };
  for (const [name, words] of Object.entries(plugin.assets.find(({ id }) => id === shown)?.texts ?? {})) {
    texts[name as TextGap] = words.replace(/\{\{(\w+)\}\}/g, (_, gap: BrandText) => own[gap]);
  }
  return texts;
}

/** The root's attributes: size and colours as classes, the type looked at, and the types without a picture. */
function rootAttributes(html: string, { root }: PluginPage, request: FillRequest, missing: ReadonlySet<string>): string {
  const own = html.slice(root.start, root.end);
  const rest = root.className === null ? own : `${html.slice(root.start, root.className.start).trimEnd()}${html.slice(root.className.end, root.end)}`;
  const className = `${root.className?.value ?? ""} ${request.size === "close" ? "close" : "full"} ${request.theme}`.trim();
  return ` class="${className.replaceAll('"', "&quot;")}" data-shown="${request.shown}" data-missing="${[...missing].join(" ")}"${rest}`;
}

/** Metadata follows the image through the capture bridge. */
export const pictureAttributes = (picture: NonNullable<ReturnType<typeof assetPicture>>): string =>
  ` data-picture="${escapeHtml(JSON.stringify(assetPictureSchema.parse(picture)))}"`;

export function readPickedPicture(metadata: string | undefined) {
  try { return assetPictureSchema.parse(JSON.parse(metadata ?? "")); } catch { return null; }
}

/**
 * The page of a place, ready to be served with `pageRules`. `readPicture` gives a project's picture as a `data:`
 * address. Throws a {@link PluginPageError} for a page that holds what it may not, before and after it is filled.
 */
export async function fillPlacePage(request: FillRequest, readPicture: (path: string) => Promise<string>): Promise<string> {
  const { plugin, place, html, brand, shown, theme } = request;
  const types = plugin.assets.map(({ id }) => id);
  const looked = plugin.assets.find(({ id }) => id === shown);
  if (!looked || !place.shows.includes(shown)) throw new PluginPageError(`${place.title} does not show ${JSON.stringify(shown)}.`);
  const page = readPluginPage(place.page, html, types);
  const texts = placeTexts(plugin, brand, shown);
  const color = colorSchema.parse(looked.color ?? brand.color);

  const missing = new Set<string>();
  const picture = async (gap: string): Promise<string> => {
    const type = looked.standsFor?.includes(gap) ? shown : gap;
    const drawn = assetPicture(brand, type, place.light?.includes(gap) ? "light" : theme, request.versions?.[type]);
    if (drawn === null) missing.add(gap);
    const path = drawn?.path;
    const address = path === undefined ? NO_PICTURE : await readPicture(path);
    if (!PICTURE_ADDRESS.test(address)) throw new PluginPageError(`${JSON.stringify(path)} is not a picture.`);
    return `src="${address}" data-asset="${type}"${drawn ? pictureAttributes(drawn) : ""}`;
  };

  const parts: string[] = [];
  let position = page.root.end;
  for (const gap of page.gaps) {
    if (gap.start < page.root.end) throw new PluginPageError(`${place.page}: a gap may not stand before the page's root.`);
    parts.push(html.slice(position, gap.start), gap.kind === "text" ? plainText(texts[gap.name]) : gap.kind === "color" ? color : await picture(gap.type));
    position = gap.end;
  }
  const filled = `${html.slice(0, page.root.start)}${rootAttributes(html, page, request, missing)}${parts.join("")}${html.slice(position)}`;
  readPluginPage(place.page, filled, types, true);
  return filled;
}

/**
 * What a browser may do on the two pages of a place, as `Content-Security-Policy`. The plugin's page runs no script
 * at all and loads nothing. Designplane's own page around it runs only the scripts with `nonce`, a one-time code that
 * is new each time a page is served and never stands in the plugin's page.
 */
export function pageRules(nonce: string): { readonly plugin: string; readonly outer: string } {
  if (!/^[A-Za-z\d_-]{16,}$/.test(nonce)) throw new Error("The one-time code of a page needs 16 or more letters and digits");
  return {
    plugin: "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
    outer: `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'`,
  };
}
