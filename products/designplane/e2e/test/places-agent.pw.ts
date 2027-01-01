// What an agent sees of places and assets: the daemon's own pictures, and the picture a person copies.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { placeUrlPath } from "@designplane/core";
import { chromium, expect, test, type Page } from "@playwright/test";
// From the source: the package gives its tools only over MCP and the command line.
import { createPlaywrightProvider, preparePlace, type BrowserDriver } from "../../cli/src/daemon/screenshots.js";
import { createDesignplaneToolHost } from "../../cli/src/tools.js";
import { localServer, startPlaces, type PlacesServer } from "./support/places.js";

const FILE = "src/design/assets.json";
const NOTE = "Made up for tests. Pebble does not exist.";
/** The address of every request the headless browser made for a page. */
const asked: string[] = [];
let places: PlacesServer;
let tool: (args: Record<string, unknown>) => Promise<{ png: Buffer | null; reason: string | null }>;

test.beforeEach(async () => {
  asked.length = 0;
  const load = (): Promise<BrowserDriver> => Promise.resolve({
    chromium: {
      async launch(options) {
        const browser = await chromium.launch(options);
        return {
          close: () => browser.close(),
          isConnected: () => browser.isConnected(),
          async newContext(shape) {
            const context = await browser.newContext(shape);
            context.on("request", (request) => asked.push(request.url()));
            return context;
          },
        };
      },
    },
  });
  places = await startPlaces(null, "/", undefined, createPlaywrightProvider({ load }));
  await places.openUrl();
  const host = createDesignplaneToolHost(places.root);
  tool = async (args) => {
    const result = await host.call("screenshot_frame", args);
    const image = result.content.find((block) => block.type === "image") as { data: string } | undefined;
    return { png: image ? Buffer.from(image.data, "base64") : null, reason: (result.structuredContent as { unavailableReason: string | null }).unavailableReason };
  };
  // The dev server tells the daemon where it is a moment after the start.
  await expect.poll(async () => (await tool({ id: "asset:pebble/badge/tern" })).reason).toBeNull();
});
test.afterEach(() => places.close());

const size = (png: Buffer | null) => [png!.readUInt32BE(16), png!.readUInt32BE(20)];
/** The colours of a picture at these points, as [red, green, blue]. */
const colors = (page: Page, png: Buffer | null, points: [number, number][]) => page.evaluate(async ({ data, points }) => {
  const image = new Image();
  image.src = `data:image/png;base64,${data}`;
  await image.decode();
  const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  return points.map(([x, y]) => [...context.getImageData(x, y, 1, 1).data].slice(0, 3));
}, { data: png!.toString("base64"), points });

test("a place and a 48 px asset have their exact size, light and dark, and ask only the dev server", async ({ page }) => {
  const [light, dark] = [await tool({ id: "asset:pebble/badge/tern" }), await tool({ id: "asset:pebble/badge/tern", theme: "dark" })];
  expect([size(light.png), size(dark.png)]).toEqual([[48, 48], [48, 48]]);
  expect(await colors(page, light.png, [[6, 6], [24, 24]])).toEqual([[255, 255, 255], [31, 95, 120]]);
  expect(await colors(page, dark.png, [[6, 6], [24, 24]])).toEqual([[12, 27, 33], [124, 196, 220]]);

  const post = "place:pebble/post/tern";
  const [day, night, close] = [await tool({ id: post }), await tool({ id: post, theme: "dark" }), await tool({ id: post, size: "close" })];
  expect([size(day.png), size(night.png), size(close.png)]).toEqual([[1200, 760], [1200, 760], [600, 560]]);
  expect(await colors(page, day.png, [[4, 4], [4, 755]])).toEqual([[244, 241, 234], [244, 241, 234]]);
  expect(await colors(page, night.png, [[4, 4]])).toEqual([[29, 27, 24]]);

  expect(asked.length).toBeGreaterThan(10);
  expect(asked.filter((url) => new URL(url).origin !== places.origin && !url.startsWith("data:"))).toEqual([]);
});

test("a brand, an asset and a version that were added as the skill says are seen in a place", async ({ page }) => {
  const badge = (color: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="${color}"/></svg>`;
  await writeFile(join(places.root, "brand/cove.svg"), badge("#102030"));
  await writeFile(join(places.root, "brand/cove-bold.svg"), badge("#c03010"));
  const file = JSON.parse(await readFile(join(places.root, FILE), "utf8")) as { brands: unknown[] };
  file.brands.push({ id: "cove", name: "Cove", color: "#1f5f78", assets: { badge: { versions: { Calm: "brand/cove.svg", Bold: "brand/cove-bold.svg" } } } });
  await writeFile(join(places.root, FILE), JSON.stringify(file));
  // The badge is the round face at the start of the post: 560 px wide, in the middle, 40 px from the top.
  const face: [number, number][] = [[320 + 24, 40 + 24]];
  const post = { id: "place:pebble/post/cove", asset: "badge" };
  expect(await colors(page, (await tool(post)).png, face)).toEqual([[16, 32, 48]]);
  expect(await colors(page, (await tool({ ...post, versions: { badge: "Bold" } })).png, face)).toEqual([[192, 48, 16]]);
});

test("the note of a place in a tab of its own is in no picture of an agent, and once in a copied one", async ({ page }) => {
  for (const [wanted, count] of [[null, 0], [NOTE, 1]] as const) {
    await page.goto(`${places.origin}${placeUrlPath({ plugin: "pebble", place: "post", brand: "tern", asset: "card", theme: "light", size: "whole" })}`);
    await expect(page.getByText(NOTE)).toBeVisible();
    const prepared = await page.evaluate(preparePlace(wanted)) as { problem: string | null; noteHeight: number };
    expect(prepared.problem).toBeNull();
    await expect(page.getByText(NOTE)).toHaveCount(count);
    expect(await page.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height))).toBe(760 + prepared.noteHeight);
  }
});

test("a hostile page asks nothing of another address in the daemon's browser either", async () => {
  const outside = await localServer((_request, response) => response.end("outside"));
  try {
    places.hostile = `<!doctype html><html><head><link rel="stylesheet" href="${outside.origin}/style.css"><style>body { background: url(${outside.origin}/ground.png); }</style></head>`
      + `<body><p>Still here</p><img src="${outside.origin}/picture.png"><iframe src="${outside.origin}/frame"></iframe><script>fetch("${outside.origin}/script")</script></body></html>`;
    expect(size((await tool({ id: "place:pebble/post/tern" })).png)).toEqual([1200, 760]);
    places.hostile = `<!doctype html><html><head><meta http-equiv="refresh" content="0;url=${outside.origin}/moved"></head><body>Moves</body></html>`;
    await tool({ id: "place:pebble/post/tern" });
    expect(outside.requests).toEqual([]);
    // The same page without the locks does ask, so the server above would have heard it.
    places.hostile = `<!doctype html><img src="${outside.origin}/picture.png">`;
    places.open = { rule: true, sandbox: true };
    await tool({ id: "place:pebble/post/tern" });
    expect(outside.requests).toContain("/picture.png");
  } finally {
    await outside.close();
  }
});

test("a place whose picture is gone gives the reason, not a picture of the message", async () => {
  await writeFile(join(places.root, "brand/card-light.svg"), "no picture");
  const { png, reason } = await tool({ id: "place:pebble/post/tern" });
  expect(png).toBeNull();
  expect(reason).toMatch(/card-light\.svg/);
});

test("the button on a place copies the whole window with the note under it, although nothing is picked", async ({ page }) => {
  const requested: string[] = [];
  page.context().on("request", (request) => requested.push(request.url()));
  // Keeps the copied picture, so that no test touches a real clipboard.
  await page.addInitScript(() => {
    const kept = window as unknown as { copied?: string };
    navigator.clipboard.write = async ([item]) => {
      const bytes = new Uint8Array(await (await item!.getType("image/png")).arrayBuffer());
      kept.copied = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
    };
  });
  const canvas = await places.openUrl();
  await page.goto(canvas);
  const tile = page.locator("article.tile", { hasText: "Pebble Post" }).first();
  await tile.hover();
  await tile.getByRole("button", { name: "Copy a screenshot" }).click();
  await expect(page.getByText("Tern · Pebble Post, light, copied as a picture.")).toBeVisible();
  const png = Buffer.from((await page.evaluate(() => (window as unknown as { copied: string }).copied)), "base64");
  const [width, height] = size(png);
  expect(width).toBe(1200);
  expect(height).toBeGreaterThan(760 + 24);
  expect(height).toBeLessThan(760 + 80);
  // The window's ground ends where it should, and the line under it is written on white.
  expect(await colors(page, png, [[4, 755], [4, 764]])).toEqual([[244, 241, 234], [255, 255, 255]]);
  const plain = (await tool({ id: "place:pebble/post/tern" })).png;
  expect(size(plain)).toEqual([1200, 760]);
  const line = Array.from({ length: 120 }, (_, x): [number, number] => [16 + x, 760 + 20]);
  expect((await colors(page, png, line)).some(([red]) => red! < 128)).toBe(true);
  await expect(page.getByText(NOTE).first()).toBeVisible();

  const own = new Set([places.origin, ...requested.filter((url) => url.startsWith("http://127.0.0.1")).map((url) => new URL(url).origin)]);
  expect(own.size).toBe(2);
  expect([...requested, ...asked].filter((url) => /^(?:https?|wss?):/.test(url) && !own.has(new URL(url).origin))).toEqual([]);
});
