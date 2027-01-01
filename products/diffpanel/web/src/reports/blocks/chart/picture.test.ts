// @vitest-environment node
import { readFileSync } from "node:fs";
import { renderChartToSVG } from "chartfn/server";
import type { ReportLink } from "diffpanel";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { linkHref } from "../../model";
import { pictureDrawer } from "./picture";
import type { ChartPicture } from "./pictures";
import { chartWidth, type DrawnChart } from "./spec";
import { coloursFromCss } from "./app-colours";
import { CHART_PALETTE, CHART_TOKENS, CHART_TONES, chartColours, type ChartColours } from "./theme";

// The finished pictures of an export, drawn by ChartFn itself and without a DOM, as in an export. Synthetic charts only.

const css = readFileSync(`${import.meta.dirname}/../../../app.css`, "utf8");
const OUTER = "https://example.com/list?a=1&b=2";
const LONG = "Import and export of notebooks with attachments from the older archive format";

vi.mock("chartfn/server", { spy: true });

const CHARTS: Record<DrawnChart["kind"], DrawnChart> = {
  bar: { type: "chart", kind: "bar", title: "Merged", unit: "PRs", series: [{ label: "core", value: 12, prev: 10, link: { to: "other" } }, { label: LONG, value: 7, link: { url: OUTER } }, { label: "docs", value: 0 }] },
  line: { type: "chart", kind: "line", title: "Open", x: ["Mon", "Tue"], series: [{ label: "bugs", values: [4, 7] }, { label: "ideas", values: [1, 0] }] },
  area: { type: "chart", kind: "area", title: "Use", unit: "GB", x: ["Mon", "Tue"], series: [{ label: "disk", values: [4, 7] }] },
  combined: { type: "chart", kind: "combined", title: "Queue", x: ["Mon", "Tue"], series: [{ label: "merged", as: "bar", values: [4, 7] }, { label: "waiting", as: "line", values: [1, 3] }] },
  stacked: { type: "chart", kind: "stacked", title: "Runs", max: 20, categories: ["Mon", "Tue"], series: [{ label: "passed", values: [14, 17], tone: "ok" }, { label: "failed", values: [1, 3], tone: "danger" }] },
  pie: { type: "chart", kind: "pie", title: "Types", series: [{ label: "features", value: 14, link: { url: OUTER } }, { label: "repairs", value: 6 }] },
  donut: { type: "chart", kind: "donut", title: "Time", unit: "h", series: [{ label: "features", value: 14, link: { to: "other" } }, { label: "repairs", value: 6 }] },
  scatter: { type: "chart", kind: "scatter", title: "Size", xLabel: "lines", series: [{ label: "PRs", points: [{ x: 10, y: 2, label: "first", link: { to: "other" } }, { x: 400, y: 30, link: { url: OUTER } }] }] },
};
const EVERY = Object.values(CHARTS).map((chart) => [chart.kind, chart] as const);

const hrefFor = (link: ReportLink) => linkHref(link);
function draw(block: DrawnChart, href = hrefFor, drawer = pictureDrawer()) {
  const drawing = drawer(block, href);
  return drawing && drawing !== "too-tall" ? drawing.pictures : undefined;
}
const named = ({ size }: ChartPicture) => size;
const isRound = (kind: DrawnChart["kind"]) => kind === "pie" || kind === "donut";
/** The least width a picture takes and its height. One that fills its frame says the least width in its style. */
const sizeOf = ({ svg }: ChartPicture) => {
  const [, width, height, least] = /^<svg[^>]* width="(\d+|100%)" height="(\d+)"(?:[^>]* style="[^"]*min-width:(\d+)px)?/.exec(svg)!;
  return [Number(width === "100%" ? least : width), Number(height)];
};
const { DOMParser } = new JSDOM("").window;
const parsed = ({ svg }: ChartPicture) => {
  const picture = new DOMParser().parseFromString(svg, "image/svg+xml");
  expect(picture.querySelector("parsererror")).toBeNull();
  return picture;
};
const links = (picture: ChartPicture) => [...parsed(picture).querySelectorAll("a")].map((link) => link.getAttribute("href"));

describe.each(EVERY)("the pictures of a %s chart", (kind, chart) => {
  const pictures = draw(chart)!;

  it("are one for each size", () => {
    expect(pictures.map(named)).toEqual(isRound(kind) ? ["wide", "middle", "narrow"] : ["wide", "narrow"]);
    const low = kind === "bar" ? 179 : 220;
    const high = kind === "bar" ? 116 : 260;
    expect(pictures.map(sizeOf)).toEqual([[640, high], ...(isRound(kind) ? [[440, high]] : []), [320, low]]);
    expect(pictures.map(({ width }) => width)).toEqual(pictures.map((picture) => sizeOf(picture)[0]));
  });

  it("fill the width of their frame, and a round one keeps its size", () => {
    for (const { svg } of pictures) expect(/^<svg[^>]* width="100%"/.test(svg)).toBe(!isRound(kind));
  });

  it("take every colour and the font from the page", () => {
    const known = new Set([...Object.values(CHART_TOKENS), ...CHART_PALETTE, ...Object.values(CHART_TONES), "--dp-font"].map((variable) => `var(${variable})`));
    for (const picture of pictures) {
      const used = [...parsed(picture).querySelectorAll(":not(clipPath *)")].flatMap((element) => ["fill", "stroke", "stop-color", "font-family"].flatMap((name) => element.getAttribute(name) ?? []));
      const own = new Set(used.filter((value) => value !== "none" && value !== "transparent" && !/^url\(#c1-/.test(value)));
      expect([...own].filter((value) => !known.has(value)), named(picture)).toEqual([]);
      expect(own.has("var(--dp-font)") && own.size > 2, named(picture)).toBe(true);
    }
  });

  it("hold no style, script or outside resource, and names of their own", () => {
    const ids = pictures.flatMap((picture) => [...parsed(picture).querySelectorAll("[id]")].map(({ id }) => [`c1-${picture.size[0]}`, id] as const));
    for (const [prefix, id] of ids) expect(id.startsWith(prefix), id).toBe(true);
    expect(new Set(ids.map(([, id]) => id)).size).toBe(ids.length);
    for (const picture of pictures) {
      const drawing = parsed(picture);
      expect(drawing.querySelectorAll("style, script, image, foreignObject")).toHaveLength(0);
      // The only styles are the widths of a picture that fills its frame.
      const styles = [...drawing.querySelectorAll("[style]")].map((element) => element.getAttribute("style")!);
      expect(styles.filter((style) => !/^(?:(?:box-sizing|min-width|padding|overflow|width):[\w\s.%+()-]+;?)+$/.test(style))).toEqual([]);
      for (const element of drawing.querySelectorAll("*")) {
        for (const { name, value } of element.attributes) {
          expect(name).not.toMatch(/^on/i);
          if (/https?:/.test(value) && !name.startsWith("xmlns")) expect([element.tagName, name, value]).toEqual(["a", "href", OUTER]);
        }
      }
    }
  });

  it("are the same bytes each time, whatever was drawn in between", () => {
    for (const [, between] of EVERY) draw(between);
    expect(draw(chart)).toEqual(pictures);
  });
});

it("shows the whole bar name in the wide and narrow pictures", () => {
  for (const picture of draw(CHARTS.bar)!) {
    const lines = [...parsed(picture).querySelectorAll("text")].map((text) => text.textContent);
    expect(lines.join(" "), named(picture)).toContain(LONG);
  }
});

it("measures bar labels with the font of the app", () => {
  expect(draw(CHARTS.bar)).toBeDefined();
  expect(vi.mocked(renderChartToSVG).mock.lastCall?.[0].options?.theme).toMatchObject({ fontFamily: coloursFromCss(css).light.theme.fontFamily });
});

it("a pie names its parts from half of a page on, and not on a phone", () => {
  const texts = draw(CHARTS.pie)!.map((picture) => [named(picture), [...parsed(picture).querySelectorAll("text")].map((text) => text.textContent)] as const);
  expect(Object.fromEntries(texts)).toMatchObject({ wide: expect.arrayContaining(["features", "repairs"]), middle: expect.arrayContaining(["features", "repairs"]), narrow: ["14", "6"] });
});

describe("the links in a picture", () => {
  it.each([
    ["bar", ["#r-other", OUTER]], ["pie", [OUTER]], ["donut", ["#r-other"]], ["scatter", ["#r-other", OUTER]], ["line", []],
  ] as const)("are those of the marks of a %s chart", (kind, expected) => {
    for (const picture of draw(CHARTS[kind])!) expect(links(picture), named(picture)).toEqual(expected);
  });

  it("leave out a link that has no address in the export", () => {
    const without = draw(CHARTS.bar, (link) => linkHref(link, undefined, () => false))!;
    for (const picture of without) expect(links(picture), named(picture)).toEqual([OUTER]);
  });

  it("refuse the pictures when an address is not allowed", () => {
    expect(draw(CHARTS.bar, () => "javascript:void 0")).toBeUndefined();
  });
});

describe("the size of a picture", () => {
  const stacked = (columns: number, label: (index: number) => string): DrawnChart =>
    ({ type: "chart", kind: "stacked", title: "s", categories: Array.from({ length: columns }, (_, index) => label(index)), series: [{ label: "a", values: Array.from({ length: columns }, () => 3) }] });
  const bars = (rows: number): DrawnChart => ({ type: "chart", kind: "bar", title: "b", series: Array.from({ length: rows }, (_, index) => ({ label: `row ${index}`, value: index })) });

  it("grows with the columns of a stacked chart, in both sizes", () => {
    const chart = stacked(20, (index) => `Day ${index}`);
    expect(chartWidth(chart)).toBeGreaterThan(760);
    expect(draw(chart)!.map(sizeOf)).toEqual([260, 220].map((height) => [chartWidth(chart), height]));
  });

  it("ends at 4096 for a stacked chart of any width", () => {
    expect(sizeOf(draw(stacked(300, (index) => `${LONG} ${index}`))![0]!)).toEqual([4096, 260]);
  });

  it("follows the rows of a bar chart up to the last one that is drawn", () => {
    const height = sizeOf(draw(bars(170))![0]!)[1]!;
    expect(height).toBe(4088);
  });

  it("reports when a bar chart is too tall", () => {
    expect(pictureDrawer()(bars(171), hrefFor)).toBe("too-tall");
  });

  it("has no limit of rows for the other kinds", () => {
    const x = Array.from({ length: 400 }, (_, index) => `day ${index}`);
    expect(draw({ type: "chart", kind: "line", title: "l", x, series: [{ label: "a", values: x.map((_, index) => index) }] })).toHaveLength(2);
  });
});

it("a chart ChartFn refuses gets no pictures", () => {
  const series = Array.from({ length: 101 }, (_, index) => ({ label: `s${index}`, values: [index] }));
  expect(draw({ type: "chart", kind: "line", title: "l", x: ["Mon"], series })).toBeUndefined();
});

it("text from a report stays text, in full in the mark's title", () => {
  const label = `</title><script>alert("x")</script> & ${LONG}`;
  for (const picture of draw({ type: "chart", kind: "bar", title: "b", series: [{ label, value: 1 }] })!) {
    const drawing = parsed(picture);
    expect(drawing.querySelector("script")).toBeNull();
    expect([...drawing.querySelectorAll("title")].some((title) => title.textContent!.includes(label))).toBe(true);
  }
});

it("each chart of one export has its own names", () => {
  // The stripes of a colour used twice are what a picture has to name.
  const striped: DrawnChart = { type: "chart", kind: "stacked", title: "s", categories: ["Mon"], series: ["one", "two", "three"].map((label) => ({ label, values: [2], tone: "info" })) };
  const drawer = pictureDrawer();
  const ids = [striped, CHARTS.line, striped].flatMap((chart) => draw(chart, hrefFor, drawer)!.flatMap((picture) => [...parsed(picture).querySelectorAll("[id]")].map(({ id }) => id)));
  expect(ids.length).toBeGreaterThan(0);
  expect(new Set(ids).size).toBe(ids.length);
});

describe("the colours of the other tests", () => {
  it("keeps an important root token when the dark rule has a normal declaration", () => {
    const important = `${css}\n:root { --dp-card: #123456 !important; }\n:root[data-theme="dark"] { --dp-card: #abcdef; }`;
    expect(coloursFromCss(important).dark.theme.background).toBe("#123456");
  });

  it.each(["light", "dark"] as const)("are those the page computes from app.css in the %s scheme", (mode) => {
    const { window } = new JSDOM(`<html data-theme="${mode}"><head><style>${css}</style></head></html>`);
    const styles = window.getComputedStyle(window.document.documentElement);
    for (const token of [...Object.values(CHART_TOKENS), ...CHART_PALETTE, ...Object.values(CHART_TONES), "--dp-font"]) expect(styles.getPropertyValue(token), token).not.toBe("");
    // jsdom drops the spaces after the commas of a font list.
    const unspaced = ({ theme, tones }: ChartColours) => ({ theme: { ...theme, fontFamily: theme.fontFamily.replace(/,\s*/g, ",") }, tones });
    expect(unspaced(coloursFromCss(css)[mode])).toEqual(unspaced(chartColours(mode, (token) => styles.getPropertyValue(token))));
  });
});
