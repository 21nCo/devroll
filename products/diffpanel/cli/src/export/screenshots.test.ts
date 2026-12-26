import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetStore } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { isDecisionItem, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startReviewDaemon } from "../serve/index.js";
import { TINY_PNGS } from "../testing/tiny-pngs.js";
import { runExport } from "./export-command.js";
import { clock, mondayBundle, renderer } from "./fixture.js";

// Screenshots of a review in the local library, through to the exported page.
const EXPORTED_AT = "2026-12-20T09:21:00.000Z";

let home: string;
let request: ReviewRequest;
let refs: string[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-export-screenshots-"));
  const library = await AssetStore.open(home);
  refs = [];
  for (const png of TINY_PNGS) refs.push((await library.addBytes(png)).asset.ref);
  library.close();
  request = await mondayBundle();
  const viewport = { width: 1440, height: 900 };
  request.items.find(isDecisionItem)!.evidence = [{
    type: "screenshots", id: "shots", title: "Before and after", for: { items: ["hunk-1"] },
    shots: [
      { id: "one", label: "One", viewport, theme: "light", before: refs[0]!, after: refs[1]! },
      { id: "two", label: "Two", viewport, theme: "light", before: refs[1]!, after: refs[2]! },
    ],
  }];
  const store = await ReviewStore.open(home);
  try {
    await store.publish(request);
  } finally {
    await store.close();
  }
});

afterEach(() => rm(home, { recursive: true, force: true }));

const written = async () => {
  const [html] = (await runExport({ reviewId: request.reviewId }, { home, renderer, now: clock(EXPORTED_AT) })).split("\n");
  return readFile(html!, "utf8");
};
const carried = (html: string) => JSON.parse(/<script type="application\/json" id="diffpanel-screenshots">(.*?)<\/script>/.exec(html)![1]!) as {
  images: Record<string, string>; diffs: Record<string, { diff: { changedPixels: number; totalPixels: number; areas: unknown[] }; mask: string }>;
};

it("puts the library's images and masks in the page, by the command and by the daemon alike", async () => {
  const html = await written();
  const { images, diffs } = carried(html);
  expect(Object.keys(images)).toEqual(refs);
  expect(Object.values(images).every((uri) => uri.startsWith("data:image/webp;base64,"))).toBe(true);
  expect(Object.keys(diffs)).toEqual([`${refs[0]} ${refs[1]}`, `${refs[1]} ${refs[2]}`]);
  for (const { diff, mask } of Object.values(diffs)) {
    expect(diff).toMatchObject({ changedPixels: 1, totalPixels: 1, areas: [{ x: 0, y: 0, width: 1, height: 1 }] });
    expect(mask.startsWith("data:image/png;base64,iVBORw0KGgo")).toBe(true);
  }
  expect(html).not.toContain("/api/assets");

  const daemon = await startReviewDaemon({ home, port: 0, renderer, now: clock(EXPORTED_AT) });
  try {
    const response = await fetch(`${daemon.url}/api/reviews/${encodeURIComponent(request.reviewId)}/export?format=html`, {
      headers: { authorization: `Bearer ${daemon.info.token}` }, signal: AbortSignal.timeout(8_000),
    });
    expect(await response.text()).toBe(html);
  } finally {
    await daemon.close();
  }
});

it("still exports when an image is gone from the library", async () => {
  const library = await AssetStore.open(home);
  await rm(library.pathOf(refs[0]!));
  await library.remove(refs[2]!);
  library.close();
  const { images, diffs } = carried(await written());
  expect(Object.keys(images)).toEqual([refs[1]]);
  expect(diffs).toEqual({});
});
