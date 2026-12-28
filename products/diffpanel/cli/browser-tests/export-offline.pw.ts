import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { decodeImage, readImageMetadata } from "@diffpanel/storage";
import { grayProfile, profileChunk, solidPng, wideProfile } from "../src/export/image-fixture";
import { colourProfile } from "../src/export/image-metadata";
import { TINY_PNGS } from "../src/testing/tiny-pngs";

// Opens each HTML export from disk with the network blocked, as it would open from a mail attachment or a backup.
type Input = { request: { reviewId: string }; decisions: unknown; reportId?: string; exportedAt: string; screenshots?: unknown };
const { inlineScreenshots, renderExport } = (await import(new URL("../../web/dist/export/render.js", import.meta.url).href)) as {
  inlineScreenshots: (input: Input, open: () => Promise<unknown>) => Promise<unknown>;
  renderExport: (input: Input) => { html: string; json: string; files: { html: string } };
};

const example = async (name: string) => JSON.parse(await readFile(new URL(`../../examples/reports/${name}.json`, import.meta.url), "utf8"));
const monday = await example("monday-bundle");
const vite = await example("vite-week");
const EXPORTED_AT = "2026-12-20T09:21:00Z";
const decisions = {
  monday: await example("monday-decisions"),
  vite: { schema: "diffpanel.decisions/1", reviewId: vite.reviewId, revision: 1, snapshot: "0".repeat(64), state: "open", submittedAt: null, decisions: [], open: [], stale: [], summary: "No decisions." },
};

let directory: string;
test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "diffpanel-export-"));
});
test.afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function openExport(page: import("@playwright/test").Page, input: Input) {
  const { html, files } = renderExport(input);
  const file = join(directory, files.html);
  await writeFile(file, html);
  const requests: string[] = [];
  page.on("request", (request) => {
    if (!/^(file|data):/.test(request.url())) requests.push(request.url());
  });
  await page.route(/^https?:/, (route) => route.abort());
  expect((await page.goto(pathToFileURL(file).href))?.ok()).toBe(true);
  return { requests, file };
}

const EXAMPLES: [string, Input][] = [
  ["the Monday bundle", { request: monday, decisions: decisions.monday, exportedAt: EXPORTED_AT }],
  ["the Vite week report", { request: vite, decisions: decisions.vite, exportedAt: EXPORTED_AT }],
  ["one Monday report", { request: monday, decisions: decisions.monday, reportId: "build-health", exportedAt: EXPORTED_AT }],
];

for (const [name, input] of EXAMPLES) {
  test(`opens ${name} from disk with no request, styled, and every in-page anchor resolves`, async ({ page }) => {
    const opened = await openExport(page, input);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const dangling = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')]
        .filter((link) => !document.getElementById(decodeURIComponent(link.getAttribute("href")!.slice(1))))
        .map((link) => link.getAttribute("href")));
    expect(dangling).toEqual([]);
    expect(await page.locator('a[href^="#"]').count()).toBeGreaterThan(0);
    // The component styles and the font are in the file: the page is laid out as designed, not as plain HTML.
    expect(await page.locator("main").evaluate((element) => getComputedStyle(element).maxWidth)).toBe("1100px");
    expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toContain("Twenty One Native");
    expect(opened.requests).toEqual([]);
  });
}

test("sorts and filters a table and opens a folded section from a link, with the network blocked", async ({ page }) => {
  const opened = await openExport(page, EXAMPLES[0]![1]);

  const runs = page.locator("#r-build-health--runs");
  await runs.getByRole("button", { name: /^Minutes/ }).click();
  const values = () => runs.locator("tbody tr td:nth-child(3)").evaluateAll((cells) => cells.map((cell) => Number((cell as HTMLElement).dataset.v)));
  await expect(runs.getByRole("columnheader", { name: /Minutes/ })).toHaveAttribute("aria-sort", "descending");
  const sorted = await values();
  expect(sorted).toEqual([...sorted].sort((a, b) => b - a));
  await runs.getByRole("button", { name: /^Minutes/ }).click();
  await expect(runs.getByRole("columnheader", { name: /Minutes/ })).toHaveAttribute("aria-sort", "ascending");
  expect(await values()).toEqual([...sorted].reverse());

  const reports = page.locator("#r-weekly-pulse--reports-table");
  await reports.getByRole("searchbox").fill("flaky");
  await expect(reports.locator("tbody tr:visible")).toHaveCount(1);
  await expect(reports.locator("[data-count]")).toHaveText("1 of 4 rows");
  await reports.getByRole("searchbox").fill("");

  const details = page.locator("#r-worker-review--details");
  await expect(details).toHaveJSProperty("open", false);
  await page.locator('a[href="#r-worker-review--slow-run"]').first().click();
  await expect(details).toHaveJSProperty("open", true);
  const row = page.locator("#r-worker-review--slow-run");
  await expect(row).toBeVisible();
  await expect(row).toBeInViewport();
  await expect(row).toBeFocused();
  expect(opened.requests).toEqual([]);
});

test("opens on a link into a folded section", async ({ page }) => {
  const { html, files } = renderExport(EXAMPLES[0]![1]);
  const file = join(directory, `deep-${files.html}`);
  await writeFile(file, html);
  await page.goto(`${pathToFileURL(file).href}#r-worker-review--slow-run`);
  await expect(page.locator("#r-worker-review--details")).toHaveJSProperty("open", true);
  await expect(page.locator("#r-worker-review--slow-run")).toBeInViewport();
  await expect(page.locator("#r-worker-review--slow-run")).toBeFocused();
});

test("follows the system's light or dark setting, live, with the network blocked", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  const opened = await openExport(page, EXAMPLES[0]![1]);
  const colours = () => page.evaluate(() => ({
    scheme: getComputedStyle(document.documentElement).colorScheme,
    background: getComputedStyle(document.body).backgroundColor,
    text: getComputedStyle(document.body).color,
  }));
  const light = await colours();
  expect(light).toMatchObject({ scheme: "light", background: "rgb(252, 252, 252)" });

  await page.emulateMedia({ colorScheme: "dark" });
  const dark = await colours();
  expect(dark).toMatchObject({ scheme: "dark", background: "rgb(17, 17, 19)" });
  expect(dark.text).not.toBe(light.text);

  await page.emulateMedia({ colorScheme: "light" });
  expect(await colours()).toEqual(light);
  expect(opened.requests).toEqual([]);
});

// A page of a synthetic app: the after image moves the button and recolours it.
function screenshot(side: "before" | "after") {
  const image = { width: 2000, height: 1000, data: new Uint8Array(2000 * 1000 * 4) };
  const button = side === "before" ? { x: 200, colour: [40, 90, 200] } : { x: 1200, colour: [20, 140, 80] };
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const inside = x >= button.x && x < button.x + 400 && y >= 600 && y < 700;
      image.data.set([...(inside ? button.colour : [245, 245, 245]), 255], (y * image.width + x) * 4);
    }
  }
  return image;
}

test("compares screenshots in every mode, with the network blocked", async ({ page }) => {
  const before = `sha256:${"a".repeat(64)}`;
  const after = `sha256:${"b".repeat(64)}`;
  const request = structuredClone(monday);
  const shot = { viewport: { width: 2000, height: 1000 }, theme: "light", before, after };
  request.items.find((item: { type?: string }) => item.type !== "report").evidence = [{
    type: "screenshots", id: "ui", title: "Sample page", for: { items: ["hunk-1"] }, mode: "side",
    shots: [{ id: "changed", label: "Changed", ...shot }, { id: "new", label: "New", ...shot, before: null }],
  }];
  const area = (x: number) => ({ x, y: 600, width: 400, height: 100 });
  const size = { width: 2000, height: 1000 };
  const input = { ...EXAMPLES[0]![1], request };
  const screenshots = await inlineScreenshots(input, async () => ({
    image: async (ref: string) => screenshot(ref === before ? "before" : "after"),
    diff: async () => ({
      diff: { ...size, beforeSize: size, afterSize: size, changedPixels: 80_000, totalPixels: 2_000_000, areas: [area(200), area(1200)] },
      // Stretched over the comparison, as the viewer does with any mask.
      mask: TINY_PNGS[0]!,
    }),
    close: () => {},
  }));
  const failed: string[] = [];
  page.on("pageerror", (error) => failed.push(error.message));
  const opened = await openExport(page, { ...input, screenshots });

  const viewer = page.getByRole("region", { name: "Screenshots: Sample page" });
  const loaded = () => viewer.locator("img:visible").evaluateAll((images) => images.map((image) => (image as HTMLImageElement).naturalWidth));
  for (const [name, mode, images] of [["Side by side", "side", 2], ["Slider", "slider", 2], ["Toggle", "toggle", 1], ["Onion skin", "onion", 2], ["Changes", "diff", 2]] as const) {
    await viewer.getByRole("button", { name, exact: true }).click();
    const compare = viewer.locator(`[data-compare="${mode}"]`);
    await expect(compare).toBeVisible();
    await expect(compare.locator("[data-compare-summary]")).toHaveText("4% of pixels changed · 2 areas");
    await expect(compare.locator("img:visible")).toHaveCount(images);
    // The screenshots are carried 1600 px wide.
    await expect.poll(async () => (await loaded()).filter((width) => width === 1600).length).toBeGreaterThanOrEqual(mode === "toggle" || mode === "diff" ? 1 : 2);
    // The mask is decoded, not only laid out: it is 1 px wide, and an image that failed is 0.
    if (mode === "diff") await expect.poll(() => compare.locator("[data-mask]").evaluate((mask) => (mask as HTMLImageElement).naturalWidth)).toBe(1);
  }
  await viewer.getByRole("button", { name: "Slider", exact: true }).click();
  await viewer.getByRole("slider").fill("20");
  await expect(viewer.locator('[data-side="after"]')).toHaveCSS("clip-path", "inset(-2px -2px -2px 20%)");
  await viewer.getByRole("button", { name: /^New/ }).click();
  await expect(viewer.getByText("New screen")).toBeVisible();
  await expect(viewer.getByAltText("New, after")).toBeVisible();
  expect(failed).toEqual([]);
  expect(opened.requests).toEqual([]);
});

test("shows the screenshots without scripts, and a turned one upright", async ({ browser }) => {
  const [first, second] = [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`];
  const request = structuredClone(monday);
  const shot = { viewport: { width: 2000, height: 1000 }, theme: "light" };
  request.items.find((item: { type?: string }) => item.type !== "report").evidence = [{
    type: "screenshots", id: "ui", title: "Sample page", for: { items: ["hunk-1"] },
    shots: [{ id: "same", label: "Same", ...shot, before: first, after: first }, { id: "turned", label: "Turned", ...shot, before: null, after: second }],
  }];
  const input = { ...EXAMPLES[0]![1], request };
  const screenshots = await inlineScreenshots(input, async () => ({
    image: async (ref: string) => ref === first ? screenshot("before") : { ...screenshot("after"), orientation: 6 },
    diff: async () => null,
    close: () => {},
  }));
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const opened = await openExport(page, { ...input, screenshots });
    for (const [name, wide] of [["Same, before", true], ["Same, after", true], ["Turned, after", false]] as const) {
      const image = page.getByRole("img", { name });
      await expect(image).toBeVisible();
      const [, , width, height] = (await image.getAttribute("viewBox"))!.split(" ").map(Number);
      expect(width! > height!).toBe(wide);
      // The image the place draws, or refers to, decodes at the size it is carried in.
      const carried = await image.evaluate(async (svg) => {
        const from = svg.querySelector("use")?.getAttribute("href");
        const picture = new Image();
        picture.src = (from ? document.querySelector(from) : svg.querySelector("image"))!.getAttribute("href")!;
        await picture.decode();
        return picture.naturalWidth;
      });
      expect(carried).toBe(1600);
    }
    await expect(page.locator("image[data-image]")).toHaveCount(2);
    await expect(page.getByText("New screen")).toBeVisible();
    expect(opened.requests).toEqual([]);
  } finally {
    await context.close();
  }
});

test("shows an image with a colour profile in the colours of the original file", async ({ page }) => {
  const plain = { wide: solidPng([200, 40, 40]), gray: solidPng([100]) };
  const originals = { wide: solidPng([200, 40, 40], profileChunk(wideProfile())), gray: solidPng([100], profileChunk(grayProfile(1.2))) };
  const refs = { wide: `sha256:${"a".repeat(64)}`, gray: `sha256:${"b".repeat(64)}` };
  const request = structuredClone(monday);
  const shot = { viewport: { width: 8, height: 8 }, theme: "light", before: null };
  request.items.find((item: { type?: string }) => item.type !== "report").evidence = [{
    type: "screenshots", id: "ui", title: "Sample page", for: { items: ["hunk-1"] },
    shots: [{ id: "wide", label: "Wide", ...shot, after: refs.wide }, { id: "gray", label: "Gray", ...shot, after: refs.gray }],
  }];
  const screenshots = await inlineScreenshots({ ...EXAMPLES[0]![1], request }, async () => ({
    image: async (ref: string) => {
      const bytes = ref === refs.wide ? originals.wide : originals.gray;
      return { ...decodeImage("image/png", bytes), profile: colourProfile(readImageMetadata("image/png", bytes)) };
    },
    diff: async () => null,
    close: () => {},
  })) as { images: Record<string, string> };
  // The middle pixel as the browser shows it, in sRGB.
  const colour = (address: string) => page.evaluate(async (src) => {
    const picture = new Image();
    picture.src = src;
    await picture.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: 8, height: 8 }).getContext("2d")!;
    canvas.drawImage(picture, 0, 0);
    return [...canvas.getImageData(4, 4, 1, 1).data.slice(0, 3)];
  }, address);
  const address = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;
  const apart = (one: number[], other: number[]) => Math.max(...one.map((value, index) => Math.abs(value - other[index]!)));
  for (const name of ["wide", "gray"] as const) {
    const shown = await colour(address(originals[name]));
    // The browser uses the profile, so the plain pixels look different.
    expect(apart(shown, await colour(address(plain[name])))).toBeGreaterThan(10);
    expect(apart(shown, await colour(screenshots.images[refs[name]]!))).toBeLessThanOrEqual(4);
  }
});
