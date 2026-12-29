import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { reviewDecisionsSchema, type ReviewDecisionItem, type ReviewRequest } from "diffpanel";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import monday from "../../../examples/reports/monday-bundle.json";
import mondayDecisions from "../../../examples/reports/monday-decisions.json";
import { placeScreenshots } from "./bundle";
import { IMAGE_BUDGET } from "./model";
import { renderExport } from "./render";
import { dataUri } from "./screenshots/encode";
import type { InlineScreenshots } from "./screenshots/model";

// Synthetic data only: the repository is public. The images are random bytes; nothing here decodes them.
const EXPORTED_AT = "2026-12-20T09:21:00Z";
const DECISIONS = reviewDecisionsSchema.parse(mondayDecisions);
const ref = (index: number) => `sha256:${index.toString(16).padStart(64, "0")}`;

/** Six pairs with a mask each: twelve images of `imageSize` bytes. */
function shots(imageSize: number) {
  const inlined: InlineScreenshots = { images: {}, diffs: {} };
  for (let index = 0; index < 12; index += 1) inlined.images[ref(index)] = dataUri("image/webp", randomBytes(imageSize));
  for (let index = 0; index < 12; index += 2) {
    inlined.diffs[`${ref(index)} ${ref(index + 1)}`] = {
      diff: { beforeSize: { width: 40, height: 30 }, afterSize: { width: 40, height: 30 }, width: 40, height: 30, changedPixels: 1, totalPixels: 1200, areas: [] },
      mask: dataUri("image/png", randomBytes(1000)),
    };
  }
  return inlined;
}

function exported(imageSize: number) {
  const request = structuredClone(monday) as unknown as ReviewRequest;
  const decision = request.items.find((item) => item.type !== "report") as ReviewDecisionItem;
  decision.evidence = [{
    type: "screenshots", id: "shots", title: "Sample", for: { items: ["hunk-1"] },
    shots: Array.from({ length: 6 }, (_, index) => ({
      id: `shot-${index}`, label: `View ${index}`, viewport: { width: 1440, height: 900 }, theme: "light" as const, before: ref(index * 2), after: ref(index * 2 + 1),
    })),
  }];
  const screenshots = shots(imageSize);
  return { screenshots, result: renderExport({ request, decisions: DECISIONS, exportedAt: EXPORTED_AT, revisioned: true, screenshots }) };
}

/** The images are in the page itself, the comparisons in its data. */
const data = (html: string) => ({
  ...JSON.parse(/<script type="application\/json" id="diffpanel-screenshots">(.*?)<\/script>/.exec(html)![1]!),
  images: Object.fromEntries([...html.matchAll(/<image [^>]*data-image="([^"]+)" href="([^"]+)"/g)].map(([, of, uri]) => [of, uri])),
}) as InlineScreenshots;
const bytes = (uri: string) => Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");
const footer = (html: string) => /<p class="xs muted foot[^"]*">([\s\S]*?)<\/p>/.exec(html)?.[1];

describe("an export with 30 MB of images", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "diffpanel-bundle-"));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it("is a ZIP file whose page finds every image in assets/", async () => {
    const { screenshots, result } = exported(2_500_000);
    expect(result).toMatchObject({ form: "bundle", screenshots: 12, imageBytes: 30_006_000 });
    expect(result.files).toEqual({ html: `${monday.reviewId}-r1.zip`, json: `${monday.reviewId}-r1.json` });

    for (const [path, content] of Object.entries(unzipSync(result.bundle!))) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), content);
    }
    const page = await readFile(join(folder, "review.html"), "utf8");
    expect(page).toBe(result.html);
    expect(page).not.toMatch(/data:image\/(?:webp|png)/);
    expect(footer(page)).toContain("stay inside it");
    expect(footer(page)).toContain("Its images are in the <code>assets</code> folder");
    expect(footer(page)).toContain("the JSON file paired with this ZIP");
    expect(footer(page)).not.toContain(`<code>${result.files.json}</code>`);
    const { images, diffs } = data(page);
    const paths = [...Object.values(images), ...Object.values(diffs).map(({ mask }) => mask)];
    expect(new Set(paths).size).toBe(18);
    expect(paths.every((path) => /^assets\/[a-z]+-\d+\.(?:webp|png)$/.test(path))).toBe(true);
    for (const [of, path] of Object.entries(images)) expect(bytes(screenshots.images[of]!).equals(await readFile(join(folder, path)))).toBe(true);
    for (const [key, { mask, diff }] of Object.entries(diffs)) {
      expect(bytes(screenshots.diffs[key]!.mask).equals(await readFile(join(folder, mask)))).toBe(true);
      expect(diff).toEqual(screenshots.diffs[key]!.diff);
    }
  });
});

it("tells the page the size of each image file beside it", () => {
  const { screenshots, result } = exported(2_500_000);
  const { bytes: sizes } = data(result.html);
  expect(sizes).toEqual(Object.fromEntries(Object.entries(screenshots.images).map(([of, uri]) => [of, bytes(uri).length])));
});

it("stays one file under the budget, with every image inside", () => {
  const { screenshots, result } = exported(1_000);
  expect(result).toMatchObject({ form: "file", screenshots: 12, imageBytes: 18_000 });
  expect(result.bundle).toBeUndefined();
  expect(result.files.html).toBe(`${monday.reviewId}-r1.html`);
  expect(footer(result.html)).toContain(`<code>${result.files.json}</code>`);
  expect(data(result.html)).toEqual(screenshots);
  expect(result.html).not.toContain("assets/");
  expect(result.html).not.toContain("Its images are in the");
});

it("counts the images and the masks, and becomes a bundle only past 25 MB", () => {
  expect(IMAGE_BUDGET).toBe(25_000_000);
  const inlined = shots(1_000);
  expect(placeScreenshots(inlined, 18_000).form).toBe("file");
  expect(placeScreenshots(inlined, 17_999).form).toBe("bundle");
  expect(placeScreenshots()).toMatchObject({ form: "file", screenshots: 0, imageBytes: 0 });
});
