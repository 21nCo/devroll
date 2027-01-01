import type { PlacesInfo } from "@designplane/core";
import { unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportFiles, iconFile, makeFiles, zipFiles } from "./files";
import { placeGroups } from "./plan";
import { viewerAssets } from "./viewer";
import { pebble } from "./test-support";

const ORIGIN = "http://127.0.0.1:5173";
const filesOf = (info: PlacesInfo, brand = "tern", only: string | null = null, choice = {}) => exportFiles(info, brand, choice, ORIGIN, only);
const names = (...args: Parameters<typeof filesOf>) => filesOf(...args).map(({ path }) => path);

describe("the files of an export", () => {
  it("are those the asset type names, light and dark, each with its size", () => {
    expect(names(pebble(), "tern", "badge")).toEqual(["tern/badge/badge-light.ico", "tern/badge/badge-light.png", "tern/badge/badge-dark.ico", "tern/badge/badge-dark.png"]);
    expect(filesOf(pebble(), "tern", "badge")[0]!.file).toEqual({ name: "badge.ico", width: 32, height: 32, note: "Old browsers" });
    expect(names(pebble(), "wren")).toEqual(["wren/card/card.png", "wren/card/card.jpg", "wren/card/card.svg"]);
    expect(names(pebble(), "tern")).toHaveLength(6 + 1 + 4 + 1);
    expect(names(pebble(), "none")).toEqual([]);
    expect(names(pebble(), "wren", "badge")).toEqual([]);
  });

  it("keeps a shared asset's definitions with their own plugins", () => {
    const info = pebble();
    info.plugins.push(...pebble((plugin) => {
      plugin.name = "stone";
      const badge = plugin.assets.find(({ id }) => id === "badge")!;
      Object.assign(badge, { title: "Stone Badge", width: 96, exports: [{ name: "stone.png", width: 96, height: 48 }] });
    }).plugins);
    const download = exportFiles(info, "tern", {}, ORIGIN, "badge", "stone")[0];
    expect(download).toMatchObject({ source: expect.stringContaining("/asset/stone/badge"), file: { name: "stone.png", width: 96 } });
    expect(viewerAssets(info, "tern", "stone")).toContainEqual({ id: "badge", title: "Stone Badge" });
    const board = placeGroups(info, "light", {}, true)[0]!.frames.find(({ board }) => board)!;
    expect(board.rows.flat()).toEqual(expect.arrayContaining([
      expect.objectContaining({ width: 48, asset: expect.objectContaining({ plugin: "pebble", type: "badge" }) }),
      expect.objectContaining({ width: 96, asset: expect.objectContaining({ plugin: "stone", type: "badge" }) }),
    ]));
  });

  it("have an SVG only where the source is one", () => {
    const info = pebble();
    info.brands[0]!.brand.assets["card"] = { light: "brand/card.png", dark: "brand/card.SVG" };
    expect(names(info, "tern", "card")).toEqual(["light.png", "light.jpg", "dark.png", "dark.jpg", "dark.svg"].map((name) => `tern/card/card-${name}`));
  });

  it("come from the version that is shown", () => {
    const info = pebble();
    info.brands[0]!.brand.assets["card"] = { versions: { First: "brand/one.png", Second: { light: "brand/two.svg", dark: "brand/three.svg" } } };
    expect(names(info, "tern", "card")).toEqual(["tern/card/card.png", "tern/card/card.jpg"]);
    const second = filesOf(info, "tern", "card", { tern: { card: "Second" } });
    expect(second).toHaveLength(6);
    for (const { source } of second) expect(new URL(source).searchParams.get("version")).toBe("card:Second");
    expect(second.map(({ source }) => new URL(source).searchParams.get("theme"))).toEqual(["light", "light", "light", "dark", "dark", "dark"]);
  });

  it("are the same without any one place", () => {
    const all = filesOf(pebble());
    for (const { id } of pebble().plugins[0]!.plugin.places) {
      expect(filesOf(pebble((plugin) => { plugin.places = plugin.places.filter((place) => place.id !== id); }))).toEqual(all);
    }
  });
});

describe("making them", () => {
  afterEach(() => vi.unstubAllGlobals());
  const svg = (size: string) => `<svg xmlns="http://www.w3.org/2000/svg" ${size}><title>Größe</title></svg>`;
  const page = (type: string, text: string) => `<!doctype html><body><img src="data:${type};base64,${btoa(String.fromCharCode(...new TextEncoder().encode(text)))}" alt=""></body>`;
  /** The dev server: gives each answer once, then the last one again. */
  function serve(...answers: (string | Response)[]) {
    const fetch = vi.fn(async () => { const next = answers.length > 1 ? answers.shift()! : answers[0]!; return typeof next === "string" ? new Response(next) : next.clone(); });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  const svgs = () => filesOf(pebble(), "tern", "card").filter(({ path }) => path.endsWith(".svg"));

  it("leaves an SVG of the right size as it is, and gives another the size of the file", async () => {
    const right = svg('width="1200" height="630"');
    const text = async (source: string) => { serve(page("image/svg+xml", source)); return (await makeFiles(svgs().slice(0, 1)))[0]!.blob.text(); };
    expect(await text(right)).toBe(right);
    const small = new DOMParser().parseFromString(await text(svg('width="600px" height="315"')), "image/svg+xml").documentElement;
    expect(["width", "height", "viewBox"].map((name) => small.getAttribute(name))).toEqual(["1200", "630", "0 0 600 315"]);
    const bare = new DOMParser().parseFromString(await text(svg('viewBox="0 0 40 21"')), "image/svg+xml").documentElement;
    expect(["width", "height", "viewBox"].map((name) => bare.getAttribute(name))).toEqual(["1200", "630", "0 0 40 21"]);
    expect(bare.textContent).toBe("Größe");
  });

  it("gives no file at all when one cannot be made, and says which and why", async () => {
    const good = page("image/svg+xml", svg('width="1200" height="630"'));
    serve(good, new Response('<!doctype html><p class="problem">The picture "brand/card-dark.svg" is not there.</p>', { status: 500 }));
    await expect(makeFiles(svgs())).rejects.toThrow('tern/card/card-dark.svg could not be made, so nothing was saved. The picture "brand/card-dark.svg" is not there.');
    serve(page("image/png", "no SVG"));
    await expect(makeFiles(svgs())).rejects.toThrow("tern/card/card-light.svg could not be made, so nothing was saved. The asset's file is not an SVG.");
    serve(page("image/svg+xml", "<svg"));
    await expect(makeFiles(svgs())).rejects.toThrow("The SVG is not well-formed.");
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("no"))));
    await expect(makeFiles(svgs())).rejects.toThrow("The project's dev server does not answer.");
  });

  it("reads a source once for all its files", async () => {
    const fetch = serve(page("image/svg+xml", svg('width="1200" height="630"')));
    const [light, dark] = svgs();
    await makeFiles([light!, { ...light!, path: "again.svg" }, dark!]);
    expect(fetch.mock.calls.map(([source]: unknown[]) => source)).toEqual([light!.source, dark!.source]);
  });

  it("writes an icon with its size and where its picture is, 0 for 256", async () => {
    const bytes = async (side: number) => new DataView(await iconFile(new Blob(["picture"]), side, side).arrayBuffer());
    const icon = await bytes(32);
    expect([icon.getUint16(0, true), icon.getUint16(2, true), icon.getUint16(4, true), icon.getUint8(6), icon.getUint8(7), icon.getUint32(14, true), icon.getUint32(18, true)]).toEqual([0, 1, 1, 32, 32, 7, 22]);
    expect(new TextDecoder().decode(icon.buffer.slice(22))).toBe("picture");
    expect((await bytes(256)).getUint8(6)).toBe(0);
  });

  it("puts every file into the zip under its path", async () => {
    const zip = await zipFiles([{ path: "tern/card/card.png", blob: new Blob(["one"]) }, { path: "tern/badge/badge.ico", blob: new Blob(["two"]) }]);
    const inside = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    expect(Object.entries(inside).map(([path, data]) => [path, new TextDecoder().decode(data)])).toEqual([["tern/card/card.png", "one"], ["tern/badge/badge.ico", "two"]]);
  });
});
