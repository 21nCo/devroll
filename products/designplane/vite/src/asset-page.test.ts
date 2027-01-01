import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assetUrlPath, innerAssetUrlPath, layoutFileSchema, readAssetUrl, readPlaceUrl, type AssetAddress } from "@designplane/core";
import { addPlugin, checkPluginFolder, checkProject } from "@designplane/core/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { servePlace } from "./places.js";

const support = resolve(dirname(fileURLToPath(import.meta.url)), "../../e2e/test/support");
const badge: AssetAddress = { plugin: "pebble", asset: "badge", brand: "tern", theme: "light" };
let folder: string;
let root: string;

/** Beside the made-up types, one of 16 and one of 2048 × 756. */
const MORE_TYPES = [["dot", 16, 16], ["wide", 2048, 756]] as const;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), "designplane-asset-")));
  vi.stubEnv("DESIGNPLANE_PROJECTS_FILE", join(folder, "home/designplane-projects.json"));
  root = join(folder, "project");
  await mkdir(join(root, "src/design"), { recursive: true });
  await cp(join(support, "pebble-project/brand"), join(root, "brand"), { recursive: true });
  const project = JSON.parse(await readFile(join(support, "pebble-project/assets.json"), "utf8")) as { brands: { assets: Record<string, unknown> }[] };
  const plugin = JSON.parse(await readFile(join(support, "pebble/plugin.json"), "utf8")) as { assets: unknown[] };
  for (const [id, width, height] of MORE_TYPES) {
    plugin.assets.push({ id, title: `The ${id}`, width, height, exports: [{ name: `${id}.png`, width, height }] });
    project.brands[0]!.assets[id] = `brand/${id}.svg`;
    await writeFile(join(root, `brand/${id}.svg`), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"/>`);
  }
  await writeFile(join(root, "src/design/assets.json"), JSON.stringify(project));
  await cp(join(support, "pebble"), join(folder, "pebble"), { recursive: true });
  await writeFile(join(folder, "pebble/plugin.json"), JSON.stringify(plugin));
  await addPlugin(await checkPluginFolder(join(folder, "pebble")), root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

async function get(url: string, headers: Record<string, string> = {}) {
  let status = 0;
  let rule = "";
  let body = "";
  const response = {
    writeHead(code: number, sent: Record<string, string>) { status = code; rule = sent["content-security-policy"] ?? ""; return response; },
    end(text: string) { body = text; },
  };
  const served = await servePlace({ method: "GET", headers } as unknown as IncomingMessage, response as unknown as ServerResponse, {
    project: { projectRoot: root, framesDirectory: "src/design" }, url, withBase: (path) => path,
  });
  return { served, status, rule, body };
}
const picture = async (path: string) => `src="data:image/svg+xml;base64,${(await readFile(join(root, path))).toString("base64")}"`;

describe("one asset by itself", () => {
  it("has an address of its own", () => {
    expect(assetUrlPath(badge)).toBe("/__designplane/asset/pebble/badge?brand=tern&theme=light");
    expect(readAssetUrl(assetUrlPath(badge))).toEqual({ address: badge, inner: false });
    expect(readAssetUrl(innerAssetUrlPath(badge))).toEqual({ address: badge, inner: true });
    expect(readPlaceUrl(assetUrlPath(badge))).toBeNull();
    for (const wrong of ["/__designplane/asset/pebble/badge?brand=tern", "/__designplane/asset/pebble?brand=tern&theme=light", "/__designplane/asset/pebble/badge/more?brand=tern&theme=light", "/__designplane/asset/%2e%2e/badge?brand=tern&theme=light"]) {
      expect(readAssetUrl(wrong), wrong).toMatchObject({ address: null });
    }
  });

  it("measures exactly what its type measures, in two pages with both locks", async () => {
    for (const [asset, width, height] of [...MORE_TYPES, ["badge", 48, 48], ["card", 1200, 630]] as const) {
      const outer = await get(assetUrlPath({ ...badge, asset }));
      expect(outer.status).toBe(200);
      expect(outer.body).toContain(`style="width:${width}px;height:${height}px"`);
      expect(outer.body).toContain('<iframe sandbox="allow-same-origin" inert');
      expect(outer.body.match(/<script/g)).toHaveLength(1);
      expect(outer.rule).toContain("script-src 'nonce-");
      const inner = await get(innerAssetUrlPath({ ...badge, asset }), { "sec-fetch-dest": "iframe" });
      expect(inner.body).toContain(`width: ${width}px; height: ${height}px; max-width: none;`);
      expect(inner.body).not.toContain("<script");
      expect(inner.rule).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'");
    }
    expect((await get(innerAssetUrlPath(badge), { "sec-fetch-dest": "document" })).status).toBe(403);
  });

  it("shows the light and the dark file, or the only one, and stands on the dark ground in dark", async () => {
    const page = async (asset: string, theme: "light" | "dark") => (await get(innerAssetUrlPath({ ...badge, asset, theme }))).body;
    expect(await page("badge", "light")).toContain(await picture("brand/badge-light.svg"));
    expect(await page("badge", "dark")).toContain(await picture("brand/badge-dark.svg"));
    for (const theme of ["light", "dark"] as const) expect(await page("sign", theme)).toContain(await picture("brand/sign.svg"));
    for (const asset of ["badge", "sign"]) {
      expect(await page(asset, "dark")).toContain("html { background: #35363a; }");
      expect(await page(asset, "light")).not.toContain("#35363a");
    }
  });

  it("says what is not there", async () => {
    expect(await get(assetUrlPath({ ...badge, brand: "wren" }))).toMatchObject({ status: 404, body: expect.stringContaining("Wren has no Badge.") });
    expect(await get(assetUrlPath({ ...badge, asset: "poster" }))).toMatchObject({ status: 404, body: expect.stringContaining("has no asset type named poster.") });
    expect(await get("/__designplane/asset/pebble/badge")).toMatchObject({ status: 400, body: expect.stringContaining("The address of an asset names") });
    expect((await get("/other")).served).toBe(false);
  });
});

describe("a picture of another size than its type", () => {
  /** The start of a PNG file that says it is `width` × `height`. */
  const png = (width: number, height: number) => {
    const data = Buffer.alloc(33);
    data.write("\x89PNG\r\n\x1a\n", 0, "latin1");
    data.writeUInt32BE(13, 8);
    data.write("IHDR", 12, "latin1");
    data.writeUInt32BE(width, 16);
    data.writeUInt32BE(height, 20);
    return data;
  };
  const sizes = async () => (await checkProject(root)).problems;

  it("is shown at the type's size, and the check names both sizes", async () => {
    expect(await sizes()).toEqual([]);
    await writeFile(join(root, "brand/sign.svg"), png(300, 200));
    expect((await get(innerAssetUrlPath({ ...badge, asset: "sign" }))).body).toContain("width: 512px; height: 512px;");
    expect(await sizes()).toEqual([{ code: "asset_size", filePath: "brand/sign.svg", message: "assets.json: tern: assets.sign: the picture is 300 × 200, and Sign of Pebble is 512 × 512. It is shown at the size of Sign." }]);
    await writeFile(join(root, "brand/sign.svg"), png(512, 512));
    expect(await sizes()).toEqual([]);
  });

  it("counts by its proportions when it is drawn by numbers, and is read in every kind", async () => {
    const put = async (data: string | Buffer) => {
      await writeFile(join(root, "brand/sign.svg"), data);
      return (await sizes()).map(({ message }) => /the picture is (\d+ × \d+)/.exec(message)?.[1] ?? message);
    };
    expect(await put('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"/>')).toEqual([]);
    expect(await put('<svg xmlns="http://www.w3.org/2000/svg" width="40px" height="20"/>')).toEqual(["40 × 20"]);
    expect(await put(Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 8, 0, 4, 0]))).toEqual(["8 × 4"]);
    expect(await put(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc2, 0, 11, 8, 0, 5, 0, 9, 3]))).toEqual(["9 × 5"]);
    expect(await put(Buffer.from([0, 0, 1, 0, 2, 0, 16, 16, ...Array<number>(14).fill(0), 48, 32, ...Array<number>(14).fill(0)]))).toEqual(["48 × 32"]);
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "latin1");
    webp.write("WEBPVP8X", 8, "latin1");
    webp.writeUIntLE(99, 24, 3);
    webp.writeUIntLE(49, 27, 3);
    expect(await put(webp)).toEqual(["100 × 50"]);
    // Broken off before its size: nothing is claimed.
    expect(await put(png(1, 1).subarray(0, 14))).toEqual([]);
    expect(await put("no picture")).toEqual([expect.stringContaining("is not a picture")]);
  });
});

it("a frame's width keeps its limit", () => {
  const layout = (width: number) => layoutFileSchema.safeParse({ schemaVersion: 1, widths: [width], screens: [], routes: [], tiles: {} }).success;
  expect([layout(200), layout(240)]).toEqual([false, true]);
});
