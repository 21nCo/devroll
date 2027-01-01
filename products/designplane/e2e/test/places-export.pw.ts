// The export: every file a brand's assets have, saved in the browser and opened again.
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import type { AssetsFile, PluginFile } from "@designplane/core";
import { measureProjectPicture } from "@designplane/core/node";
import { expect, test, type Download, type Page } from "@playwright/test";
import { startPlaces, type PlacesServer } from "./support/places.js";

const run = promisify(execFile);
const read = async <T>(path: string) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8")) as T;
const TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

let places: PlacesServer;
let folder: string;
test.beforeEach(async () => {
  places = await startPlaces(null);
  folder = await realpath(await mkdtemp(join(tmpdir(), "designplane-e2e-export-")));
});
test.afterEach(async () => {
  await places.close();
  await rm(folder, { recursive: true, force: true });
});

async function open(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(await places.openUrl());
  await expect(page.getByRole("button", { name: "Open viewer" })).toHaveCount(2);
}
/** Chooses an entry of an export menu. */
async function choose(page: Page, menu: string, entry: string | RegExp): Promise<void> {
  await page.getByRole("button", { name: menu }).click();
  await page.getByRole("menuitem", { name: entry }).click();
}
async function save(page: Page, menu: string, entry: string | RegExp): Promise<Download> {
  const [download] = await Promise.all([page.waitForEvent("download"), choose(page, menu, entry)]);
  return download;
}
async function saved(download: Download): Promise<string> {
  const file = join(folder, download.suggestedFilename());
  await download.saveAs(file);
  return file;
}
/** The size a browser gives a file, and the colours at these points, each as parts of its sides. */
async function look(page: Page, file: string, points: [number, number][] = []) {
  const address = `data:${TYPES[extname(file)]};base64,${(await readFile(file)).toString("base64")}`;
  return page.evaluate(async ({ address, points }) => {
    const image = new Image();
    image.src = address;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: image.naturalWidth, height: image.naturalHeight });
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return { width: image.naturalWidth, height: image.naturalHeight, colours: points.map(([x, y]) => [...context.getImageData(Math.floor(x * canvas.width), Math.floor(y * canvas.height), 1, 1).data]) };
  }, { address, points });
}
/** Every colour is this one, but for what a JPEG loses. */
function near(found: number[][], wanted: number[][]): void {
  expect(found).toHaveLength(wanted.length);
  found.forEach((colour, index) => colour.forEach((part, at) => expect(Math.abs(part - wanted[index]![at]!), `${colour.join()} for ${wanted[index]!.join()}`).toBeLessThanOrEqual(3)));
}

test("the zip of a brand opens with the system's own tool and holds every file, each of the size and type its name says", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => { if (/^(?:https?|wss?):/.test(request.url())) requests.push(request.url()); });
  await open(page);
  const download = await save(page, "Export every asset of Tern", "All 12 files of 4 assets");
  expect(download.suggestedFilename()).toBe("tern.zip");
  const zip = await saved(download);
  await run("unzip", ["-tqq", zip]);
  await run("unzip", ["-qq", zip, "-d", join(folder, "out")]);

  const plugin = await read<PluginFile>("./support/pebble/plugin.json");
  const [tern] = (await read<AssetsFile>("./support/pebble-project/assets.json")).brands;
  const wanted = plugin.assets.flatMap(({ id, exports }) => exports.flatMap((file) => (typeof tern!.assets[id] === "string" ? [""] : ["-light", "-dark"])
    .map((mark) => ({ path: `tern/${id}/${file.name.replace(".", `${mark}.`)}`, width: file.width, height: file.height }))));
  const found = (await readdir(join(folder, "out"), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(join(folder, "out").length + 1));
  expect(found.sort()).toEqual(wanted.map(({ path }) => path).sort());

  const plain = await page.context().newPage();
  const starts: Record<string, string> = { ".png": "89504e47", ".jpg": "ffd8ff", ".ico": "00000100", ".svg": Buffer.from("<svg").toString("hex") };
  for (const { path, width, height } of wanted) {
    expect((await readFile(join(folder, "out", path))).toString("hex"), path).toMatch(new RegExp(`^${starts[extname(path)]}`));
    expect(await measureProjectPicture(join(folder, "out"), path), path).toEqual({ width, height, vector: path.endsWith(".svg") });
    expect(await look(plain, join(folder, "out", path)), path).toMatchObject({ width, height });
  }
  expect(requests.filter((url) => !/^(?:http|ws):\/\/127\.0\.0\.1:/.test(url))).toEqual([]);
});

test("one asset is saved light and dark in the version that is shown, without marks or anything of a place", async ({ page }) => {
  // Left half in one colour, right half clear, and a small PNG inside the SVG.
  const png = (await page.evaluate(() => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 4, height: 4 });
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#00c800";
    context.fillRect(0, 0, 4, 4);
    return canvas.toDataURL("image/png");
  }));
  const half = (colour: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630"><path fill="${colour}" d="M0 0h600v630H0z"/><image href="${png}" x="0" y="330" width="300" height="300" preserveAspectRatio="none"/></svg>`;
  await Promise.all([["first", "#c80000"], ["light", "#0000c8"], ["dark", "#c8c800"]].map(([name, colour]) => writeFile(join(places.root, `brand/${name}.svg`), half(colour!))));
  const file = join(places.root, "src/design/assets.json");
  const assets = JSON.parse(await readFile(file, "utf8")) as AssetsFile;
  assets.brands[0]!.assets["card"] = { versions: { First: "brand/first.svg", Second: { light: "brand/light.svg", dark: "brand/dark.svg" } } };
  await writeFile(file, JSON.stringify(assets));

  await open(page);
  await page.getByRole("button", { name: "Open viewer" }).first().click();
  await page.getByRole("button", { name: "Show the crop and safe areas (G)" }).click();
  await page.getByRole("button", { name: "Export the Card" }).click();
  await expect(page.getByRole("menuitem")).toHaveText([/^card\.png\s*1200 × 630\s*$/, /^card\.jpg\s*1200 × 630\s*$/, /^card\.svg\s*1200 × 630\s*$/, /^All 3 files\s*\.zip\s*$/]);
  await page.keyboard.press("Escape");
  const plain = await page.context().newPage();
  const points: [number, number][] = [[0.25, 0.25], [0.12, 0.75], [0.75, 0.5]];
  const [red, blue, yellow, green, clear, white] = [[200, 0, 0, 255], [0, 0, 200, 255], [200, 200, 0, 255], [0, 200, 0, 255], [0, 0, 0, 0], [255, 255, 255, 255]];
  near((await look(plain, await saved(await save(page, "Export the Card", /^card\.png/)), points)).colours, [red!, green!, clear!]);

  await page.getByRole("button", { name: "Version of the Card: First" }).first().click();
  await page.getByRole("menuitem", { name: "Second" }).click();
  for (const [theme, colour] of [["light", blue!], ["dark", yellow!]] as const) {
    const one = await save(page, "Export the Card", new RegExp(`^card-${theme}\\.png`));
    expect(one.suggestedFilename()).toBe(`tern-card-card-${theme}.png`);
    near((await look(plain, await saved(one), points)).colours, [colour, green!, clear!]);
    near((await look(plain, await saved(await save(page, "Export the Card", new RegExp(`^card-${theme}\\.jpg`))), points)).colours, [colour, green!, white!]);
  }
  const zip = await save(page, "Export the Card", "All 6 files");
  expect(zip.suggestedFilename()).toBe("tern-card.zip");
  const { stdout } = await run("unzip", ["-Z1", await saved(zip)]);
  expect(stdout.trim().split("\n")).toEqual(["light", "dark"].flatMap((theme) => ["png", "jpg", "svg"].map((type) => `tern/card/card-${theme}.${type}`)));
});

test("a file that cannot be read gives a message and no zip", async ({ page }) => {
  await open(page);
  let downloads = 0;
  page.on("download", () => { downloads += 1; });
  // The last one: every other file is made by then.
  const sign = join(places.root, "brand/sign.svg");
  const picture = await readFile(sign);
  await writeFile(sign, "This is no picture.");
  await choose(page, "Export every asset of Tern", /^All 12 files/);
  await expect(page.getByText(/^tern\/sign\/sign\.png could not be made, so nothing was saved\. The picture "brand\/sign\.svg" is not a picture/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Export every asset of Tern" })).toBeEnabled();
  expect(downloads).toBe(0);
  // Once the file is back, the same menu saves the zip.
  await writeFile(sign, picture);
  await run("unzip", ["-tqq", await saved(await save(page, "Export every asset of Tern", /^All 12 files/))]);
  expect(downloads).toBe(1);
});

test("both menus can be reached in a narrow window beside the open panel", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 900 });
  await page.goto(await places.openUrl());
  const opened = async (menu: string) => {
    await page.getByRole("button", { name: menu }).click();
    const box = (await page.getByRole("menu").boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(820);
    await page.keyboard.press("Escape");
  };
  // It starts closed here, and stays once a person opened it.
  await expect(page.getByRole("button", { name: "Open viewer" })).toHaveCount(2);
  const panel = page.getByRole("complementary", { name: "Comments", exact: true });
  await expect(panel).toHaveCount(0);
  await page.getByRole("button", { name: "Show the panel" }).click();
  await expect(panel).toBeVisible();
  await opened("Export every asset of Tern");
  await page.getByRole("button", { name: "Open viewer" }).first().click();
  await expect(panel).toBeVisible();
  await opened("Export the Card");
});
