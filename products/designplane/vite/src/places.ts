/**
 * Serves a plugin's place, and one asset by itself. Each place is two pages at one address: a small outer page with Designplane's own script,
 * and in an inner frame the plugin's page, which runs no script and loads nothing. Two locks hold the inner page: the
 * browser rule it is sent with, and the sandbox of its frame. Neither is enough alone, and neither page goes through
 * Vite's HTML transforms, which would add a script.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  assetPicture, escapeHtml, fillPlacePage, innerAssetUrlPath, innerPlaceUrlPath, pageRules, pictureAttributes, readAssetUrl, readPlaceUrl, type AssetAddress, type Brand, type FillRequest,
  type PlaceAddress, type PluginAssetType, type PluginFile,
} from "@designplane/core";
import { pluginsOfProject, readAssetsFile, readPluginPageFile, readProjectPicture } from "@designplane/core/node";
import { sendHtml } from "./endpoint.js";
import { FRAME_MOUNT_ID, NOTE_MARK } from "./mount-id.js";

/** The module the outer page loads. Its resolved id has a null byte, as Vite's other virtual modules have. */
export const PLACE_MODULE_ID = "virtual:designplane/place";
/** The inner frame may be read by the page around it, and nothing else: no scripts, forms, windows or downloads. */
export const PLACE_SANDBOX = "allow-same-origin";

export interface PlaceProject {
  readonly projectRoot: string;
  readonly framesDirectory: string;
  readonly canReadPicture?: (real: string) => boolean;
}
/** Fills a place's page. Only tests hand in another one, to serve a page that the check would refuse. */
export type FillPlace = typeof fillPlacePage;

class PlaceError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function readPicture(project: PlaceProject, path: string): Promise<string> {
  return readProjectPicture(project.projectRoot, path, (real) => {
    if (project.canReadPicture?.(real) === false) throw new PlaceError(403, `The dev server does not serve picture ${JSON.stringify(path)}.`);
  });
}

interface Place {
  readonly title: string;
  /** Left out, the page is as wide as its tile. */
  readonly width?: number;
  readonly height: number;
  readonly html: string;
  /** The plugin's note, under a place that is opened by itself. An asset has none. */
  readonly note?: string;
}

/** In dark every asset stands on this ground, so that a white mark can be seen. */
const DARK_GROUND = "#35363a";

/** The plugin and the brand an address names, read anew. */
async function readNamed({ projectRoot, framesDirectory }: PlaceProject, address: { readonly plugin: string; readonly brand: string }): Promise<{ readonly folder: string; readonly plugin: PluginFile; readonly brand: Brand }> {
  const installed = (await pluginsOfProject(projectRoot)).find(({ name }) => name === address.plugin);
  if (!installed) throw new PlaceError(404, `No plugin named ${address.plugin} is on for this project. Add it with: designplane plugin add <folder>`);
  if (installed.read.status !== "ok") throw new PlaceError(500, installed.read.status === "missing" ? `The copy of the plugin ${address.plugin} is not there any more. Add it again.` : installed.read.message);
  const { plugin } = installed.read;
  const assets = await readAssetsFile(projectRoot, framesDirectory);
  if (assets.status !== "ok") throw new PlaceError(assets.status === "missing" ? 404 : 500, assets.status === "missing" ? `There is no assets.json in ${framesDirectory}. It says which brands and pictures the project has.` : assets.message);
  const brand = assets.assets.brands.find(({ id }) => id === address.brand);
  if (!brand) throw new PlaceError(404, `assets.json has no brand named ${address.brand}.`);
  return { folder: installed.folder, plugin, brand };
}

/** Everything one address shows: the plugin's page, filled with the project's texts and pictures. */
async function readPlace(project: PlaceProject, address: PlaceAddress, fill: FillPlace): Promise<Place> {
  const { folder, plugin, brand } = await readNamed(project, address);
  const place = plugin.places.find(({ id }) => id === address.place);
  if (!place) throw new PlaceError(404, `The plugin ${plugin.title} has no place named ${address.place}.`);
  if (!place.shows.includes(address.asset)) throw new PlaceError(404, `${place.title} does not show ${address.asset}.`);

  const request: FillRequest = { plugin, place, brand, html: await readPluginPageFile(folder, place.page), shown: address.asset, theme: address.theme, size: address.size, versions: address.versions ?? {} };
  return {
    title: place.title,
    height: (address.size === "close" ? place.close : place.whole).height,
    html: await fill(request, (path) => readPicture(project, path)),
    note: plugin.note,
  };
}

/** One picture at the size its type has, whatever its own is. Designplane's own page: no plugin has a part in it. */
function assetPageHtml({ width, height }: PluginAssetType, title: string, theme: AssetAddress["theme"], picture: string, attributes: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
html { background: ${theme === "dark" ? DARK_GROUND : "#fff"}; }
body { margin: 0; overflow: hidden; }
img { display: block; width: ${width}px; height: ${height}px; max-width: none; }
</style>
</head>
<body><img src="${escapeHtml(picture)}" alt="${escapeHtml(title)}"${attributes}></body>
</html>
`;
}

async function readAsset(project: PlaceProject, address: AssetAddress): Promise<Place> {
  const { plugin, brand } = await readNamed(project, address);
  const type = plugin.assets.find(({ id }) => id === address.asset);
  if (!type) throw new PlaceError(404, `The plugin ${plugin.title} has no asset type named ${address.asset}.`);
  const drawn = assetPicture(brand, type.id, address.theme, address.versions?.[type.id]);
  if (drawn === null) throw new PlaceError(404, `${brand.name} has no ${type.title}.`);
  const title = `${brand.name}: ${type.title}`;
  const picture = await readPicture(project, drawn.path);
  return { title, width: type.width, height: type.height, html: assetPageHtml(type, title, address.theme, picture, pictureAttributes(drawn)) };
}

function shell(title: string, theme: PlaceAddress["theme"] | null, script: { readonly src: string; readonly nonce: string }, body: string): string {
  return `<!doctype html>
<html lang="en"${theme === null ? "" : ` style="color-scheme:${theme}"`}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
html, body { margin: 0; }
#${FRAME_MOUNT_ID} { position: relative; overflow: hidden; }
iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
[data-designplane-layer] { position: absolute; inset: 0; }
.note { margin: 0; padding: 12px 16px; font: 13px/1.4 system-ui, sans-serif; overflow-wrap: anywhere; }
.problem { box-sizing: border-box; margin: 0; padding: 24px; font: 15px/1.5 system-ui, sans-serif; overflow-wrap: anywhere; }
</style>
</head>
<body>
${body}
<script type="module" nonce="${script.nonce}" src="${escapeHtml(script.src)}"></script>
</body>
</html>
`;
}

/**
 * The page around a plugin's page. The frame gets its address from the script, which first listens for what it loads.
 * The layer over it takes every pointer, and `inert` keeps the keyboard out, so nothing in the plugin's page can be
 * pressed: a browser does not tell this page about clicks in a frame without scripts.
 */
function outerPageHtml(place: Place, theme: PlaceAddress["theme"], innerUrl: string, script: { readonly src: string; readonly nonce: string }): string {
  return shell(place.title, theme, script, [
    `<div id="${FRAME_MOUNT_ID}" role="img" aria-label="${escapeHtml(place.title)}" style="${place.width === undefined ? "" : `width:${place.width}px;`}height:${place.height}px">`,
    `<iframe sandbox="${PLACE_SANDBOX}" inert tabindex="-1" title="${escapeHtml(place.title)}" data-page="${escapeHtml(innerUrl)}"></iframe>`,
    "<div data-designplane-layer></div>",
    "</div>",
    // Its script shows it where no other page is around this one: the canvas and the viewer have the note themselves.
    ...(place.note === undefined ? [] : [`<p class="note" ${NOTE_MARK} hidden>${escapeHtml(place.note)}</p>`]),
  ].join("\n"));
}

export interface PlaceRequest {
  readonly project: PlaceProject;
  /** The request's address below Vite's base, with its query. */
  readonly url: string;
  /** Puts a path of this server below Vite's base. */
  readonly withBase: (path: string) => string;
  readonly fill?: FillPlace;
}

/** Answers a request for a place or an asset. False when the address is neither's. What goes wrong is said on the page. */
export async function servePlace(request: IncomingMessage, response: ServerResponse, { project, url, withBase, fill = fillPlacePage }: PlaceRequest): Promise<boolean> {
  const asset = readAssetUrl(url);
  const placed = readPlaceUrl(url);
  const route = asset ?? placed;
  if (route === null) return false;
  const nonce = randomBytes(24).toString("base64url");
  const rules = pageRules(nonce);
  const script = { src: withBase(`/@id/${PLACE_MODULE_ID}`), nonce };
  const send = (status: number, html: string) => sendHtml(response, status, html, { "content-security-policy": route.inner ? rules.plugin : rules.outer });
  try {
    if (request.method !== "GET" && request.method !== "HEAD") throw new PlaceError(405, "A place can only be read.");
    // The plugin's page belongs in the frame of the page around it. A browser that says it is opened elsewhere gets none.
    const destination = request.headers["sec-fetch-dest"];
    if (route.inner && destination !== undefined && destination !== "iframe" && destination !== "empty") throw new PlaceError(403, "This page is shown only inside Designplane's own page.");
    if (asset && !asset.address) throw new PlaceError(400, "The address of an asset names a plugin and an asset type, and brand and theme (light or dark).");
    const place = asset?.address ? await readAsset(project, asset.address) : placed?.address ? await readPlace(project, placed.address, fill) : null;
    if (place === null || route.address === null) throw new PlaceError(400, "The address of a place names a plugin and a place, and brand, asset, theme (light or dark) and size (whole or close).");
    const inner = asset?.address ? innerAssetUrlPath(asset.address) : innerPlaceUrlPath(placed!.address!);
    send(200, route.inner ? place.html : outerPageHtml(place, route.address.theme, withBase(inner), script));
  } catch (error) {
    const message = `<p class="problem">${escapeHtml(error instanceof Error ? error.message : String(error))}</p>`;
    const status = error instanceof PlaceError ? error.status : 500;
    send(status, route.inner ? `<!doctype html>\n<title>Place not shown</title>\n${message}\n` : shell("Place not shown", null, script, `<div id="${FRAME_MOUNT_ID}">${message}</div>`));
  }
  return true;
}
