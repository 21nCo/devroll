import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { barHeightReport, barHeightRequest, crowdedBars, responsiveBars } from "./bar-height-fixture.js";
import { openExportFile } from "./export-file.js";
import { withReview } from "./report-fixture.js";
import { earlierValues, progress, releaseSizes } from "./status-chart-fixture.js";

// The finished charts of an HTML export, opened from disk without a network and without scripts, as in a mail program
// or a backup. Synthetic data only.
type Input = { request: { reviewId: string }; decisions: unknown; exportedAt: string };
const { renderExport } = (await import(new URL("../../web/dist/export/render.js", import.meta.url).href)) as { renderExport: (input: Input) => { html: string } };

const OUTER = "https://example.com/list?a=1&b=2";
const LONG = "Import and export of notebooks with attachments from the older archive format";
const OVERFLOW = "Too many bars to draw here. These are the values.";
const report = (id: string, blocks: unknown[]) => ({ id, type: "report", title: `Report ${id}`, summary: "s", report: { source: "sample", blocks } });
const days = Array.from({ length: 24 }, (_, index) => `Day ${index + 1}`);
const own = {
  schema: "diffpanel.review/1", reviewId: "export-charts", revision: 1, title: "Charts", ask: "Read.", requestedBy: { agent: "sample-agent" },
  createdAt: "2026-12-16T09:30:00.000Z", groups: [],
  items: [
    report("main", [
      { type: "chart", kind: "bar", id: "linked", title: "Linked", unit: "PRs", series: [
        { label: "inside", value: 12, prev: 10, link: { to: "other" } }, { label: "outside", value: 8, link: { url: OUTER } }, { label: LONG, value: 7 }, { label: "nothing", value: 0, link: { to: "other" } },
      ] },
      { type: "chart", kind: "donut", id: "shares", title: "Shares", series: [{ label: "most", value: 9, link: { to: "other" } }, { label: "rest", value: 1 }] },
      { type: "chart", kind: "stacked", id: "many", title: "Many columns", categories: days, series: [{ label: "passed", values: days.map(() => 9), tone: "ok" }, { label: "failed", values: days.map(() => 2), tone: "danger" }] },
      { type: "chart", kind: "bar", id: "too-many", title: "Too many rows", series: Array.from({ length: 281 }, (_, index) => ({ label: `row ${index}`, value: index + 1, link: { to: "other" } })) },
    ]),
    report("other", [{ type: "text", text: "Only text." }]),
    report("status", [...progress, releaseSizes, earlierValues]),
  ],
};
const example = async (name: string) => JSON.parse(await readFile(new URL(`../../examples/reports/${name}.json`, import.meta.url), "utf8"));

let directory: string;
test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "diffpanel-export-charts-"));
});
test.afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

type View = { width: number; scheme: "light" | "dark" };
const VIEWS: View[] = [1280, 390].flatMap((width) => (["light", "dark"] as const).map((scheme) => ({ width, scheme })));

/** Opens the export of a request and runs the checks. The page may ask for `follows` only and reports no error. */
async function withExport(browser: Browser, request: Input["request"], { width, scheme }: View, check: (page: Page) => Promise<void>, follows: string[] = []) {
  const decisions = { schema: "diffpanel.decisions/1", reviewId: request.reviewId, revision: 1, snapshot: "0".repeat(64), state: "open", submittedAt: null, decisions: [], open: [], stale: [], summary: "No decisions." };
  const file = join(directory, `${request.reviewId}-${scheme}-${width}.html`);
  const { html } = renderExport({ request, decisions, exportedAt: "2026-12-20T09:21:00Z" });
  const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: scheme, javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    const asked = await openExportFile(page, file, html);
    expect(asked).toEqual([]);
    await check(page);
    await expect.poll(() => asked).toEqual(follows);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}

for (const width of [390, 1280]) {
  test(`bar height at the chart width in an export (${width})`, async ({ browser }) => {
    await withExport(browser, barHeightRequest, { width, scheme: "light" }, async (page) => {
      const crowded = page.locator(`#r-${barHeightReport}--${crowdedBars.id}`);
      await expect(crowded.locator(".values li:visible")).toHaveCount(crowdedBars.series.length);
      await expect(crowded.locator(".values li:visible").last()).toContainText(crowdedBars.series.at(-1)!.label);
      await expect(crowded.locator(".reason:visible")).toHaveText(OVERFLOW);
      const responsive = page.locator(`#r-${barHeightReport}--${responsiveBars.id}`);
      if (width === 390) {
        await expect(responsive.locator(".values li:visible")).toHaveCount(responsiveBars.series.length);
        await expect(responsive.locator(".reason:visible")).toHaveText(OVERFLOW);
      }
      else await expect(responsive.locator(".picture:visible > svg")).toBeVisible();
    });
  });
}

test("a bar chart has the same label lines and height on the page and in an export at 640 px", async ({ browser, page, request }) => {
  const width = 640;
  const chart = "#r-status--project-progress";
  const labels = 'text[fill="var(--dp-muted)"]';
  let exported!: { height: number; lines: string[] };
  await withExport(browser, own, { width: 1280, scheme: "light" }, async (offline) => {
    const picture = offline.locator(`${chart} .wide > svg`);
    await expect(picture).toBeVisible();
    await expect(picture).toHaveAttribute("font-family", "var(--dp-font)");
    exported = { height: Number(await picture.getAttribute("height")), lines: await picture.locator(labels).allTextContents() };
  });
  await page.addInitScript(({ chart, width }) => {
    const lines = new Map<number, string>();
    let labelColour: string | undefined;
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
      if (this.canvas.clientWidth === width && this.canvas.closest(chart) && this.font.includes("Twenty One Native")) {
        if (labelColour === undefined) {
          const sample = document.createElement("canvas").getContext("2d")!;
          sample.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--dp-muted").trim();
          labelColour = sample.fillStyle as string;
        }
        if (this.fillStyle === labelColour) {
          lines.set(this.getTransform().transformPoint({ x, y }).y, text);
          this.canvas.dataset.labelLines = JSON.stringify([...lines].sort(([top], [bottom]) => top - bottom).map(([, line]) => line));
        }
      }
      return fillText.call(this, text, x, y, ...rest);
    };
  }, { chart, width });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await withReview(page, request, own, async (url) => {
    await page.goto(`${url}/r/status`);
    const place = page.locator(chart);
    await place.locator(".drawing").evaluate((drawing, width) => { (drawing as HTMLElement).style.width = `${width}px`; }, width);
    const canvas = place.locator("canvas[data-label-lines]").first();
    await expect(canvas).toBeVisible();
    const lines = JSON.parse((await canvas.getAttribute("data-label-lines"))!) as string[];
    expect(lines.join(" ")).toContain(progress[1]!.series.at(-1)!.label);
    expect({ height: (await place.locator(".canvas").boundingBox())!.height, lines }).toEqual(exported);
  });
});

test("a chart whose scale cannot be drawn keeps the drawing failure message", async ({ browser, page, request }) => {
  const chart = "#r-main--cannot-draw";
  const reason = "This chart could not be drawn. These are its values.";
  const invalidScale = { ...own, reviewId: "undrawable-scale", items: [report("main", [
    { type: "chart", kind: "bar", id: "cannot-draw", title: "Scale too large", series: [{ label: "Too large", value: 1e308 }] },
  ])] };
  await withReview(page, request, invalidScale, async (url) => {
    await page.goto(`${url}/r/main`);
    await expect(page.locator(chart).locator(".reason")).toHaveText(reason);
  });
  await withExport(browser, invalidScale, { width: 1280, scheme: "light" }, async (offline) => {
    await expect(offline.locator(chart).locator(".reason")).toHaveText(reason);
  });
});

for (const view of VIEWS) {
  test(`earlier marks use the bars' scale in an export (${view.width}, ${view.scheme})`, async ({ browser }) => {
    await withExport(browser, own, view, async (page) => {
      const picture = page.locator("#r-status--earlier-values .picture:visible > svg");
      const marks = await picture.evaluate((svg) => {
        const bar = (tone: string) => svg.querySelector(`[fill="var(--dp-${tone})"]`)!.getBoundingClientRect();
        const ends = [bar("danger").left, bar("ok").right, bar("warn").right, bar("danger").right];
        const texts = [...svg.querySelectorAll("text")].filter((text) => text.textContent?.startsWith("69 % · was "));
        return [...svg.querySelectorAll('[fill="var(--dp-strong)"][stroke="var(--dp-card)"]:not(text)')].map((mark, index) => {
          const bounds = mark.getBoundingClientRect();
          const number = texts[index]!.getBoundingClientRect();
          return { difference: Math.abs((bounds.left + bounds.right) / 2 - ends[index]!), gap: number.left - bounds.right, width: bounds.width };
        });
      });
      expect(marks).toHaveLength(4);
      for (const { difference, gap, width } of marks) {
        expect(difference).toBeLessThanOrEqual(1);
        expect(gap).toBeGreaterThanOrEqual(4);
        expect(width).toBeCloseTo(3, 1);
      }
    });
  });
}

for (const width of [1280, 390]) {
  const view = { width, scheme: "light" as const };
  test(`release-size columns in an export scroll only when the frame is too narrow (${width})`, async ({ browser }) => {
    await withExport(browser, own, view, async (page) => {
      const frame = page.locator("#r-status--release-sizes .frame");
      const scrolls = await frame.evaluate((element) => element.scrollWidth > element.clientWidth);
      expect(scrolls).toBe(width === 390);
      const picture = frame.locator(".picture:visible > svg");
      await expect(picture).toBeVisible();
      const words = (await picture.locator("text").allTextContents()).join(" ");
      for (const label of releaseSizes.categories) expect(words).toContain(label);
    });
  });

  test(`the exported status percent charts both name the fixed scale (${width})`, async ({ browser }) => {
    await withExport(browser, own, view, async (page) => {
      for (const chart of progress) {
        const exported = page.locator(`#r-status--${chart.id}`);
        await expect(exported.getByText("Scale ends at 100 %").first()).toBeVisible();
        await exported.getByText("Values", { exact: true }).click();
        await expect(exported.locator(".values li")).toHaveCount(chart.series.length + 1);
        await expect(exported.locator(".values")).toContainText(chart.series[0]!.label);
        await expect(exported.getByText("A full bar is 100%")).toHaveCount(0);
      }
    });
  });

  test(`the exported chart names are drawn whole (${width})`, async ({ browser }) => {
    await withExport(browser, own, view, async (page) => {
      for (const chart of progress) {
        const picture = page.locator(`#r-status--${chart.id} .picture:visible > svg`);
        const words = (await picture.locator("text").allTextContents()).join(" ");
        for (const { label } of chart.series) expect(words).toContain(label);
      }
    });
  });

  test(`the exported Monday decision is readable without a comment field (${width})`, async ({ browser }) => {
    await withExport(browser, await example("monday-bundle"), view, async (page) => {
      const decision = page.getByRole("region", { name: "Quarantine the flaky upload test" }).filter({ hasText: "Recommended: Quarantine" }).first();
      await expect(decision).toBeVisible();
      await expect(decision.getByRole("textbox")).toHaveCount(0);
    });
  });
}

/** What each chart with pictures shows, and the size its frame calls for. */
const shownPictures = (page: Page) => page.locator("figure[data-chart]:has(.picture)").evaluateAll((figures) => figures.map((figure) => {
  const visible = [...figure.querySelectorAll(".picture")].filter((picture) => getComputedStyle(picture).display !== "none");
  const box = visible[0]?.querySelector("svg")?.getBoundingClientRect();
  return {
    shown: visible.map((picture) => ["narrow", "middle", "wide"].filter((name) => picture.classList.contains(name)).join(" ")),
    // A colour the page does not know would be black.
    black: visible.flatMap((picture) => [...picture.querySelectorAll(":is(text, path, rect, circle):not(clipPath *)")]).filter((mark) => [getComputedStyle(mark).fill, getComputedStyle(mark).stroke].includes("rgb(0, 0, 0)")).length,
    size: figure.querySelector(".pictures")!.clientWidth >= 640 ? "wide" : figure.querySelector(".middle") && figure.querySelector(".pictures")!.clientWidth >= 440 ? "middle" : "narrow",
    drawn: box !== undefined && box.width >= 320 && box.height > 0,
  };
}));

/** How far each chart is wider than its frame, the height of the line that says so, and labels that are cut off or on top of each other. */
const fits = (page: Page) => page.locator("figure[data-chart]:has(.picture)").evaluateAll((figures) => figures.map((figure) => {
  const picture = [...figure.querySelectorAll(".picture")].find((one) => getComputedStyle(one).display !== "none")!;
  const drawing = picture.querySelector("svg")!.getBoundingClientRect();
  const labels = [...picture.querySelectorAll("svg text")].map((text) => ({ text: text.textContent!.trim(), box: text.getBoundingClientRect() })).filter(({ text }) => text);
  return {
    chart: figure.closest("[id]")?.id ?? "", kind: (figure as HTMLElement).dataset.chart, more: drawing.width - picture.clientWidth,
    hint: picture.querySelector(".hint")!.getBoundingClientRect().height,
    outside: labels.filter(({ box }) => box.left < drawing.left - 1 || box.right > drawing.right + 1 || box.top < drawing.top - 1 || box.bottom > drawing.bottom + 1).map(({ text }) => text),
    over: labels.flatMap((a, index) => labels.slice(index + 1).filter((b) =>
      Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left) > 1 && Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top) > 4).map((b) => `${a.text} / ${b.text}`)),
  };
}));

/** How the visible picture of each chart stands in its frame, and whether anything in it is drawn larger, smaller or out of shape. */
const filled = (page: Page) => page.locator("figure[data-chart]:has(.picture)").evaluateAll((figures) => figures.map((figure) => {
  const picture = [...figure.querySelectorAll(".picture")].find((one) => getComputedStyle(one).display !== "none")!;
  const room = picture.getBoundingClientRect();
  const svg = picture.querySelector("svg")!;
  const drawing = svg.getBoundingClientRect();
  const marks = [...svg.querySelectorAll("g :is(text, path, rect):not(clipPath *)")].map((mark) => mark.getBoundingClientRect()).filter((box) => box.width > 0 || box.height > 0);
  return {
    chart: figure.closest("[id]")!.id, kind: (figure as HTMLElement).dataset.chart!, room: room.width,
    // The empty space at each side, up to the first and the last thing that is drawn.
    left: Math.min(...marks.map((box) => box.left)) - room.left, right: room.right - Math.max(...marks.map((box) => box.right)), more: drawing.width - room.width,
    fonts: [...new Set([...svg.querySelectorAll("text")].map((text) => {
      const { a, b, c, d } = (text as SVGTextElement).getScreenCTM()!;
      return `${getComputedStyle(text).fontSize}, ${Math.hypot(a, b).toFixed(2)} by ${Math.hypot(c, d).toFixed(2)}`;
    }))],
    // The slim rectangular comparison marks are checked separately from the point symbols.
    dots: [...svg.querySelectorAll('path[transform^="matrix"]:not([fill="var(--dp-strong)"][stroke="var(--dp-card)"])')]
      .map((dot) => dot.getBoundingClientRect()).filter(({ width, height }) => Math.abs(width - height) > 0.3).length,
    texts: [...svg.querySelectorAll("text")].map((text) => text.textContent!),
  };
}));
const unfold = (page: Page) => page.locator("details:not([open]):has(figure .picture) > summary").evaluateAll((all) => all.forEach((summary) => { (summary.parentElement as HTMLDetailsElement).open = true; }));

for (const width of [320, 390, 768, 1280, 1600]) {
  test(`every chart fills its frame with texts of one size (${width} wide)`, async ({ browser }) => {
    const rooms = new Set<number>();
    for (const name of ["chart-kinds", "monday-bundle", "vite-week"]) {
      await withExport(browser, await example(name), { width, scheme: "light" }, async (page) => {
        await unfold(page);
        for (const { chart, kind, room, left, right, more, fonts, dots } of await filled(page)) {
          rooms.add(Math.round(room));
          expect(fonts, `${chart} has texts of one size`).toEqual(["12px, 1.00 by 1.00"]);
          expect(dots, `${chart} has round dots`).toBe(0);
          if (kind === "pie" || kind === "donut") {
            // A round chart stands in the middle.
            if (more <= 0) expect(Math.abs(left - right), `${chart} stands in the middle`).toBeLessThan(120);
            continue;
          }
          expect(more, `${chart} is as wide as its frame`).toBeGreaterThanOrEqual(-0.5);
          expect(left, `${chart} begins at the left edge`).toBeLessThan(16);
          // Beside the plot is room for half of the last label, or for the texts of the rows in a wide font. It is the same at every width.
          expect(right, `${chart} ends at the right edge`).toBeLessThan(40);
        }
        for (const { chart, outside, over } of await fits(page)) {
          expect(outside, `${chart} has labels that are cut off`).toEqual([]);
          expect(over, `${chart} has labels on top of each other`).toEqual([]);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      });
    }
    // Charts in half of the page are among them.
    if (width >= 1280) expect(Math.min(...rooms)).toBeLessThan(0.6 * Math.max(...rooms));
  });
}

test("a pie in half of a wide page names its parts, and on a phone it does not", async ({ browser }) => {
  for (const [width, names] of [[1280, ["Docs", "Features", "Repairs", "Upkeep"]], [390, []]] as const) {
    await withExport(browser, await example("chart-kinds"), { width, scheme: "light" }, async (page) => {
      await unfold(page);
      const pie = (await filled(page)).find(({ kind }) => kind === "pie")!;
      expect(pie.texts.filter((text) => !text.endsWith(" PRs")).sort()).toEqual(names);
      expect(pie.texts.filter((text) => text.endsWith(" PRs"))).toHaveLength(4);
    });
  }
});

for (const view of VIEWS) {
  const { width, scheme } = view;
  const where = `${scheme}, ${width} wide`;

  for (const name of ["chart-kinds", "monday-bundle", "vite-week"]) {
    test(`${name} shows one picture for each chart (${where})`, async ({ browser }) => {
      await withExport(browser, await example(name), view, async (page) => {
        // A folded section hides its charts until it is opened, which needs no script.
        await unfold(page);
        const pictures = await shownPictures(page);
        expect(pictures.length).toBeGreaterThan(0);
        for (const { shown, black, size, drawn } of pictures) {
          expect(shown).toEqual([size]);
          expect(black).toBe(0);
          expect(drawn).toBe(true);
        }
        await expect(page.locator("canvas")).toHaveCount(0);
        for (const { chart, kind, more, hint, outside, over } of await fits(page)) {
          // Only a chart with columns may be wider than its frame, and only then it says that it scrolls.
          if (kind !== "stacked") expect(more, `${chart} fits its frame`).toBeLessThanOrEqual(0);
          expect(hint > 0, `${chart} says that it scrolls`).toBe(more > 1);
          expect(outside, `${chart} has labels that are cut off`).toEqual([]);
          expect(over, `${chart} has labels on top of each other`).toEqual([]);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      });
    });
  }

  test(`the links in the pictures work with the mouse and the keyboard (${where})`, async ({ browser }) => {
    await withExport(browser, own, view, async (page) => {
      const picture = page.locator("#r-main--linked .picture:visible");
      const links = picture.locator("svg a");
      expect(await links.evaluateAll((all) => all.map((link) => [link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel")])))
        .toEqual([["#r-other", null, null], [OUTER, "_blank", "noopener noreferrer"], ["#r-other", null, null]]);

      await links.nth(0).click();
      await expect(page).toHaveURL(/#r-other$/);
      await page.goBack();
      await expect(page).not.toHaveURL(/#/);

      // A row without a value is a link over its whole width too.
      await links.nth(2).focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/#r-other$/);
      await page.goBack();

      await page.locator("#r-main--shares .picture:visible svg a").focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/#r-other$/);
    });
  });

  test(`an outer link opens a tab of its own (${where})`, async ({ browser }) => {
    await withExport(browser, own, view, async (page) => {
      const address = page.url();
      const opened = page.context().waitForEvent("page");
      await page.locator("#r-main--linked .picture:visible svg a").nth(1).click();
      await opened;
      expect(page.url()).toBe(address);
    }, [OUTER]);
  });

  test(`a chart with many columns scrolls in its frame, and one with too many rows is a list (${where})`, async ({ browser }) => {
    await withExport(browser, own, view, async (page) => {
      const frame = page.locator("#r-main--many .frame");
      const { inner, outer } = await frame.evaluate((element) => ({ inner: element.scrollWidth, outer: element.clientWidth }));
      expect(inner).toBeGreaterThan(outer);
      // A line says so without a script, and only where a picture is wider than its frame.
      for (const id of ["many", "shares"]) {
        const picture = page.locator(`#r-main--${id} .picture:visible`);
        const { hint, more } = await picture.evaluate((element) => ({
          hint: element.querySelector(".hint")!.getBoundingClientRect().height, more: element.querySelector("svg")!.getBoundingClientRect().width - element.clientWidth,
        }));
        expect(hint > 0, `${id} says that it scrolls`).toBe(more > 1);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const list = page.locator("#r-main--too-many");
      await expect(list.locator(".picture")).toHaveCount(0);
      await expect(list.locator('a[href="#r-other"]:visible')).toHaveCount(281);
      // The values of a drawn chart can be opened without a script.
      const values = page.locator("#r-main--linked details");
      await expect(values).not.toHaveAttribute("open", "");
      await values.locator("summary").click();
      await expect(values).toHaveAttribute("open", "");
      await expect(values).toContainText(LONG);
    });
  });
}
