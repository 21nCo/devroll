import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { unzipSync } from "fflate";
import { TINY_PNGS } from "../src/testing/tiny-pngs";

// Unpacks an export with 30 MB of images and opens its page from disk with the network blocked.
type Screenshots = { images: Record<string, string>; diffs: Record<string, { mask: string }> };
type Input = { request: unknown; decisions: unknown; exportedAt: string; screenshots?: Screenshots };
const { inlineScreenshots, renderExport } = (await import(new URL("../../web/dist/export/render.js", import.meta.url).href)) as {
  inlineScreenshots: (input: Input, open: () => Promise<unknown>) => Promise<Screenshots>;
  renderExport: (input: Input) => { html: string; form: string; bundle?: Uint8Array };
};
const example = async (name: string) => JSON.parse(await readFile(new URL(`../../examples/reports/${name}.json`, import.meta.url), "utf8"));

let folder: string;
test.beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "diffpanel-export-bundle-"));
});
test.afterAll(() => rm(folder, { recursive: true, force: true }));

test("loads every image of an unpacked bundle from assets/ in every mode, with the network blocked", async ({ page }) => {
  const [before, after] = ["a", "b"].map((digit) => `sha256:${digit.repeat(64)}`) as [string, string];
  const request = await example("monday-bundle");
  const size = { width: 400, height: 200 };
  request.items.find((item: { type?: string }) => item.type !== "report").evidence = [{
    type: "screenshots", id: "ui", title: "Sample page", for: { items: ["hunk-1"] }, mode: "side",
    shots: [{ id: "changed", label: "Changed", viewport: size, theme: "light", before, after }],
  }];
  const input = { request, decisions: await example("monday-decisions"), exportedAt: "2026-12-20T09:21:00Z" };
  const screenshots = await inlineScreenshots(input, () => Promise.resolve({
    image: (ref: string) => Promise.resolve({ ...size, data: new Uint8Array(400 * 200 * 4).fill(ref === before ? 90 : 200) }),
    diff: () => Promise.resolve({
      diff: { ...size, beforeSize: size, afterSize: size, changedPixels: 80_000, totalPixels: 80_000, areas: [{ x: 0, y: 0, ...size }] },
      mask: TINY_PNGS[0]!,
    }),
    close: () => {},
  }));
  // Real images made large: a decoder stops at the end of the image and ignores what follows it.
  for (const [ref, uri] of Object.entries(screenshots.images)) {
    const [type, data] = uri.split(",") as [string, string];
    screenshots.images[ref] = `${type},${Buffer.concat([Buffer.from(data, "base64"), randomBytes(15_000_000)]).toString("base64")}`;
  }
  const { form, bundle } = renderExport({ ...input, screenshots });
  expect(form).toBe("bundle");
  for (const [path, content] of Object.entries(unzipSync(bundle!))) {
    const file = join(folder, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  expect((await stat(join(folder, "review.html"))).size).toBeLessThan(5_000_000);

  const requests: string[] = [];
  page.on("request", (sent) => requests.push(sent.url()));
  page.on("pageerror", (error) => requests.push(error.message));
  await page.route(/^https?:/, (route) => route.abort());
  await page.goto(pathToFileURL(join(folder, "review.html")).href);
  const viewer = page.getByRole("region", { name: "Screenshots: Sample page" });
  for (const [name, mode] of [["Side by side", "side"], ["Slider", "slider"], ["Toggle", "toggle"], ["Onion skin", "onion"], ["Changes", "diff"]] as const) {
    await viewer.getByRole("button", { name, exact: true }).click();
    const images = viewer.locator(`[data-compare="${mode}"] img`);
    await expect(images.first()).toBeAttached();
    await expect.poll(() => images.evaluateAll((all) => all.map((image) => (image as HTMLImageElement).naturalWidth))).toEqual(mode === "diff" ? [400, 1] : [400, 400]);
  }
  const root = pathToFileURL(folder).href;
  const files = [...new Set(requests.filter((url) => !url.startsWith("data:")))].sort((a, b) => a.localeCompare(b));
  expect(files).toEqual(["assets/changes-1.png", "assets/image-1.webp", "assets/image-2.webp", "review.html"].map((path) => `${root}/${path}`));
});
