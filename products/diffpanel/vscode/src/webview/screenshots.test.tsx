import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewEvidence } from "./review-evidence.js";
import { Comparison, imageRefs, LibraryImagesContext, Screenshots, screenshotsByItem, type ComparedPair, type LibraryImages, type ScreenshotsBlock } from "./screenshots.js";

const ref = (digit: string) => `sha256:${digit.repeat(64)}`;
const pair: ComparedPair = {
  label: "Fake settings",
  before: { src: "fake:before", width: 100, height: 50 },
  after: { src: "fake:after", width: 200, height: 100 },
  diff: { width: 200, height: 100, changedPixels: 640, totalPixels: 20_000, areas: [{ x: 1, y: 2, width: 3, height: 4 }, { x: 50, y: 60, width: 7, height: 8 }] },
  mask: null,
};
const compare = (props: Partial<Parameters<typeof Comparison>[0]>) =>
  renderToStaticMarkup(<Comparison pair={pair} mode="side" marked={false} onMark={() => {}} {...props} />);
const count = (markup: string, part: string) => markup.split(part).length - 1;

function block(extra: Partial<ScreenshotsBlock> = {}): ScreenshotsBlock {
  return {
    type: "screenshots", id: "fake-block", title: "Fake settings page", for: { items: ["fake-item"] },
    shots: [{ id: "wide", label: "Desktop", viewport: { width: 1440, height: 900 }, theme: "light", before: ref("a"), after: ref("b") }],
    ...extra,
  };
}

function render(shown: ScreenshotsBlock, images: Omit<LibraryImages, "compare">): string {
  return renderToStaticMarkup(<LibraryImagesContext.Provider value={{ ...images, compare: async () => null }}><Screenshots block={shown} /></LibraryImagesContext.Provider>);
}

describe("compare modes", () => {
  it("sums up the change, with the block's threshold or the 0.05% floor", () => {
    expect(compare({})).toContain("3.2% of pixels changed · 2 areas");
    expect(compare({ threshold: 5 })).toContain("No visible change");
    const nearlySame = { ...pair, diff: { ...pair.diff, changedPixels: 9 } };
    expect(compare({ pair: nearlySame })).toContain("No visible change");
    expect(compare({ pair: nearlySame, threshold: 0 })).toContain("0.04% of pixels changed");
  });

  it("shows both images side by side, each at its share of the common canvas", () => {
    const markup = compare({});
    expect(markup).toContain('src="fake:before" alt="Fake settings, before" style="width:50%');
    expect(markup).toContain('src="fake:after" alt="Fake settings, after" style="width:100%');
    expect(count(markup, "<figure>")).toBe(2);
  });

  it("starts the slider and the onion skin in the middle, and the toggle on the before image", () => {
    expect(compare({ mode: "slider" })).toContain(`clip-path:inset(${"calc(-1 * var(--uifn-border-width-strong)) ".repeat(3)}50%)`);
    expect(compare({ mode: "slider" })).toContain('aria-valuetext="50% before"');
    expect(compare({ mode: "onion" })).toContain("opacity:0.5");
    expect(compare({ mode: "toggle" })).toMatch(/visibility:hidden[^>]*><div[^>]*><img src="fake:after"/);
  });

  it("offers the sides of the toggle as one choice, with the shown one checked", () => {
    const markup = compare({ mode: "toggle" });
    expect(markup).toMatch(/<div[^>]*role="radiogroup"[^>]*>/);
    expect(markup.match(/<div[^>]*role="radiogroup"[^>]*>/)![0]).toContain('aria-label="Image shown"');
    const items = markup.match(/<button[^>]*role="radio"[^>]*>[^<]*/g)!;
    expect(items.map((item) => [item.slice(item.lastIndexOf(">") + 1), item.includes('aria-checked="true"')])).toEqual([["Before", true], ["After", false]]);
  });

  it("marks the changed areas on request, and always in Changes", () => {
    expect(count(compare({}), "data-boxes")).toBe(0);
    expect(count(compare({ marked: true }), "data-boxes")).toBe(2);
    expect(count(compare({ marked: true, threshold: 5 }), "data-boxes")).toBe(0);
    const changes = compare({ mode: "diff" });
    expect(changes).toContain("data-mask");
    expect(changes).toContain('d="M1 2h3v4h-3zM50 60h7v8h-7z"');
    expect(changes).not.toContain("Mark changes");
    expect(compare({ mode: "diff", threshold: 5 })).not.toContain("data-mask");
  });
});

describe("screenshots block", () => {
  it("waits for the image addresses before it calls an image missing", () => {
    expect(render(block(), { uris: {}, settled: false })).toContain("Loading screenshots…");
    const markup = render(block(), { uris: { [ref("b")]: "fake:b" }, settled: true });
    expect(markup).toContain("The before image is missing from the library");
    expect(markup).toContain('src="fake:b"');
    expect(markup).not.toContain("The after image is missing");
  });

  it("says a screen is new or removed, and names each view", () => {
    const view = { label: "Phone", viewport: { width: 390, height: 844 } };
    const shots = [{ ...view, id: "new", before: null, after: ref("b") }, { ...view, id: "gone", state: "empty", before: ref("a"), after: null }];
    const uris = { [ref("a")]: "fake:a", [ref("b")]: "fake:b" };
    const markup = render(block({ shots }), { uris, settled: true });
    expect(markup).toContain("New screen");
    expect(markup).toContain("2 views");
    expect(markup).toContain("<small>New</small>");
    expect(markup).toContain("<small>Removed</small>");
    expect(markup).toContain("390×844 · empty");
    expect(render(block({ shots: [shots[1]!] }), { uris, settled: true })).toContain("Screen removed");
  });
});

describe("image requests", () => {
  it("asks for each image of a review once, and for no side that is null", () => {
    const [shot] = block().shots;
    const chapter = (id: string, visuals?: ScreenshotsBlock[]) => ({ id, parentId: null, order: 1, title: id, summary: id, itemRefs: [], keyChanges: [], visuals });
    const review = { chapters: [
      chapter("one", [block()]), chapter("none"),
      chapter("two", [block({ shots: [shot!, { ...shot!, id: "new", before: null, after: ref("c") }] })]),
    ] } as unknown as Parameters<typeof imageRefs>[0];
    expect(imageRefs(review)).toEqual([ref("a"), ref("b"), ref("c")]);
  });
});

describe("placement", () => {
  it("puts a block under the first of its changes in the list, once", () => {
    const shared = block({ for: { items: ["c", "b"] } });
    expect([...screenshotsByItem([shared, block({ id: "other", for: { items: ["b"] } }), block({ id: "elsewhere" })], ["a", "b", "c"])])
      .toEqual([["b", [shared, expect.objectContaining({ id: "other" })]]]);
  });

  it("opens a file whose changes have screenshots, and keeps such a change out of the repeated edits", () => {
    const patch = '@@ -1 +1 @@\n-import { fake } from "@/old";\n+import { fake } from "@/new";';
    const files = ["one", "two", "three"].map((name) => {
      const items = [0, 1].map((ordinal) => ({
        id: `${name}-${ordinal}`, kind: "hunk" as const, filePath: `${name}.ts`, oldPath: null, status: "modified" as const, ordinal,
        oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, patch, contentHash: `${name}-${ordinal}`,
      }));
      return { id: name, filePath: `${name}.ts`, oldPath: null, status: "modified" as const, beforeBlob: "x", afterBlob: "y", additions: 2, deletions: 2, language: "typescript", size: 1, items };
    });
    const matches = files.flatMap((file) => file.items.map((item) => ({ file, item })));
    const list = (visuals: ScreenshotsBlock[]) => renderToStaticMarkup(<ReviewEvidence matches={matches} chapters={[]} visuals={visuals} onOpen={() => {}} onChapter={() => {}} />);
    expect(list([])).not.toContain("Exceptions and other edits");
    const markup = list([block({ for: { items: ["two-1"] } })]);
    const own = markup.slice(markup.indexOf("Exceptions and other edits"));
    expect(own).toContain("Screenshots: Fake settings page");
    expect(own).not.toContain("one.ts");
    expect(count(markup, "Screenshots: Fake settings page")).toBe(1);

    // Its second change stays among the repeated edits, whose own list must not show the block again.
    const shared = list([block({ for: { items: ["three-0", "two-1"] } })]);
    expect(count(shared, "Screenshots: Fake settings page")).toBe(1);
    expect(shared.indexOf("Screenshots: Fake settings page")).toBeGreaterThan(shared.indexOf("Exceptions and other edits"));
  });
});
