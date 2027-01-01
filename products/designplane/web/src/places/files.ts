/** A brand's assets as files, at the sizes their types name. They are made here in the browser, from the asset alone. */
import { assetDefinitions, assetFile, innerAssetUrlPath, type PlacesInfo, type PluginExport } from "@designplane/core";
import { zipSync } from "fflate";
import { versionsToAsk, type VersionChoice } from "./versions";

export interface ExportFile {
  /** Brand, asset type and file name: where the file is in a zip. */
  readonly path: string;
  readonly asset: string;
  /** The page of the asset by itself, which holds its picture. */
  readonly source: string;
  readonly file: PluginExport;
}

/**
 * The files of one asset, or of every asset the brand has, in the versions that are shown. An asset with a light and a
 * dark file gives both, and an SVG is offered only where the source is one. No place has a part in it.
 */
export function exportFiles({ plugins, brands }: PlacesInfo, brandId: string, choice: VersionChoice, origin: string, only: string | null = null, owner?: string): ExportFile[] {
  const brand = brands.find(({ brand }) => brand.id === brandId)?.brand;
  if (!brand) return [];
  const types = assetDefinitions(plugins, owner);
  return types.filter(({ type }) => only === null || type.id === only).flatMap(({ plugin, type }) => {
    const { id } = type;
    const location = types.some((other) => other.type.id === id && other.plugin !== plugin) ? `${plugin}/${id}` : id;
    const versions = versionsToAsk(brand, [id], choice);
    const picture = assetFile(brand, id, versions[id]);
    if (picture === undefined) return [];
    const themes = typeof picture === "string"
      ? [{ theme: "light" as const, mark: "", from: picture }]
      : (["light", "dark"] as const).map((theme) => ({ theme, mark: `-${theme}`, from: picture[theme] }));
    return themes.flatMap(({ theme, mark, from }) => type.exports
      .filter(({ name }) => !/\.svg$/i.test(name) || /\.svg$/i.test(from))
      .map((file) => ({
        path: `${brandId}/${location}/${file.name.replace(/\.\w+$/, `${mark}$&`)}`, asset: id, file,
        source: `${origin}${innerAssetUrlPath({ plugin, asset: id, brand: brandId, theme, versions })}`,
      })));
  });
}

/** The asset's own file, out of the page that shows it. The page says what is wrong with a file that cannot be read. */
async function readPicture(source: string): Promise<Blob> {
  const response = await fetch(source, { cache: "no-store" }).catch(() => null);
  if (response === null) throw new Error("The project's dev server does not answer.");
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  const [, type, data] = /^data:([^;,]+);base64,(.*)$/s.exec(page.querySelector("img")?.getAttribute("src") ?? "") ?? [];
  if (!response.ok || type === undefined || data === undefined) throw new Error(page.querySelector(".problem")?.textContent ?? "The asset's file could not be read.");
  return new Blob([Uint8Array.from(atob(data), (byte) => byte.charCodeAt(0))], { type });
}

const isSvg = ({ type }: Blob) => type === "image/svg+xml";

/** An SVG that says this size of its own. One that says it already stays as it is written. */
async function sizedSvg(svg: Blob, width: number, height: number): Promise<Blob> {
  const root = new DOMParser().parseFromString(await svg.text(), "image/svg+xml").documentElement;
  if (root.localName !== "svg" || root.querySelector("parsererror")) throw new Error("The SVG is not well-formed.");
  const own = [root.getAttribute("width"), root.getAttribute("height")];
  if (own[0] === String(width) && own[1] === String(height)) return svg;
  if (!root.hasAttribute("viewBox") && own.every((side) => /^[\d.]+(?:px)?$/.test(side ?? ""))) root.setAttribute("viewBox", `0 0 ${own.map((side) => Number.parseFloat(side!)).join(" ")}`);
  root.setAttribute("width", String(width));
  root.setAttribute("height", String(height));
  return new Blob([new XMLSerializer().serializeToString(root)], { type: svg.type });
}

async function draw(picture: Blob, width: number, height: number, type: "image/png" | "image/jpeg"): Promise<Blob> {
  const address = URL.createObjectURL(isSvg(picture) ? await sizedSvg(picture, width, height) : picture);
  try {
    const image = new Image();
    image.src = address;
    await image.decode().catch(() => { throw new Error("The browser cannot show the asset's file."); });
    const canvas = Object.assign(document.createElement("canvas"), { width, height });
    const context = canvas.getContext("2d");
    if (!context) throw new Error("The browser cannot draw it.");
    // A JPEG has nothing to see through: without a ground it would be black there.
    if (type === "image/jpeg") {
      context.fillStyle = "#fff";
      context.fillRect(0, 0, width, height);
    }
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, width, height);
    const made = await new Promise<Blob | null>((done) => canvas.toBlob(done, type, 0.9));
    if (made?.type !== type) throw new Error("The browser cannot make a picture of this size and type.");
    return made;
  } finally {
    URL.revokeObjectURL(address);
  }
}

/** An icon file with one PNG in it: a header, one entry, the picture. */
export function iconFile(png: Blob, width: number, height: number): Blob {
  const head = new DataView(new ArrayBuffer(22));
  head.setUint16(2, 1, true);
  head.setUint16(4, 1, true);
  // One byte for each side, and 0 stands for 256.
  head.setUint8(6, width);
  head.setUint8(7, height);
  head.setUint16(10, 1, true);
  head.setUint16(12, 32, true);
  head.setUint32(14, png.size, true);
  head.setUint32(18, 22, true);
  return new Blob([head.buffer, png], { type: "image/x-icon" });
}

async function makeFile(picture: Blob, { name, width, height }: PluginExport): Promise<Blob> {
  const ending = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (ending === "svg") {
    if (!isSvg(picture)) throw new Error("The asset's file is not an SVG.");
    return sizedSvg(picture, width, height);
  }
  const drawn = await draw(picture, width, height, ending === "jpg" ? "image/jpeg" : "image/png");
  return ending === "ico" ? iconFile(drawn, width, height) : drawn;
}

/** Makes these files, each source read once. If one cannot be made, none is given, and the message names it. */
export async function makeFiles(files: readonly ExportFile[]): Promise<{ readonly path: string; readonly blob: Blob }[]> {
  const pictures = new Map<string, Blob>();
  const made: { path: string; blob: Blob }[] = [];
  // One after the other: a brand can have many large pictures.
  for (const { path, source, file } of files) {
    try {
      const picture = pictures.get(source) ?? await readPicture(source);
      pictures.set(source, picture);
      made.push({ path, blob: await makeFile(picture, file) });
    } catch (error) {
      throw new Error(`${path} could not be made, so nothing was saved. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return made;
}

/** The files in one zip, stored as they are: pictures are compressed already. */
export async function zipFiles(files: readonly { readonly path: string; readonly blob: Blob }[]): Promise<Blob> {
  const entries = await Promise.all(files.map(async ({ path, blob }) => [path, new Uint8Array(await blob.arrayBuffer())] as const));
  return new Blob([zipSync(Object.fromEntries(entries), { level: 0 })], { type: "application/zip" });
}

export function download(name: string, blob: Blob): void {
  const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}
