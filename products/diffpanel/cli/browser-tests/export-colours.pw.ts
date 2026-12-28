import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { decodeImage, readImageMetadata } from "@diffpanel/storage";
import { grayProfile, profileChunk, solidPng, wideProfile } from "../src/export/image-fixture";
import { colourProfile } from "../src/export/image-metadata";

// Compares the colours an exported screenshot shows with those of its original file.
type Input = { request: unknown; decisions: unknown; exportedAt: string; screenshots?: unknown };
const { inlineScreenshots, renderExport } = (await import(new URL("../../web/dist/export/render.js", import.meta.url).href)) as {
  inlineScreenshots: (input: Input, open: () => Promise<unknown>) => Promise<unknown>;
  renderExport: (input: Input) => { html: string };
};

const example = async (name: string) => JSON.parse(await readFile(new URL(`../../examples/reports/${name}.json`, import.meta.url), "utf8"));
const monday = await example("monday-bundle");
const EXAMPLES: [string, Input][] = [
  ["the Monday bundle", { request: monday, decisions: await example("monday-decisions"), exportedAt: "2026-12-20T09:21:00Z" }],
];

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

test("shows the screenshots without scripts, and a turned one upright", async ({ browser }, testInfo) => {
  const [first, second] = [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`];
  const request = structuredClone(monday);
  const shot = { viewport: { width: 2000, height: 1000 }, theme: "light" };
  request.items.find((item: { type?: string }) => item.type !== "report").evidence = [{
    type: "screenshots", id: "ui", title: "Sample page", for: { items: ["hunk-1"] },
    shots: [{ id: "same", label: "Same", ...shot, before: first, after: first }, { id: "turned", label: "Turned", ...shot, before: null, after: second }],
  }];
  const input = { ...EXAMPLES[0]![1], request };
  const screenshot = (shade: number) => ({
    width: shot.viewport.width,
    height: shot.viewport.height,
    data: new Uint8Array(shot.viewport.width * shot.viewport.height * 4).fill(shade),
  });
  const screenshots = await inlineScreenshots(input, async () => ({
    image: async (ref: string) => ref === first ? screenshot(245) : { ...screenshot(200), orientation: 6 },
    diff: async () => null,
    close: () => {},
  }));
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const file = testInfo.outputPath("no-script.html");
    await writeFile(file, renderExport({ ...input, screenshots }).html);
    const requests: string[] = [];
    page.on("request", (request) => {
      if (!/^(file|data):/.test(request.url())) requests.push(request.url());
    });
    await page.route(/^https?:/, (route) => route.abort());
    expect((await page.goto(pathToFileURL(file).href))?.ok()).toBe(true);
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
    expect(requests).toEqual([]);
  } finally {
    await context.close();
  }
});
