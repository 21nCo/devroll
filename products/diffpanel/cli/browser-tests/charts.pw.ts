import { readFile } from "node:fs/promises";
import { expect, test as base, type BrowserContext, type Locator, type Page, type Request } from "@playwright/test";
import { barHeightReport, barHeightRequest, crowdedBars, pathBars, responsiveBars } from "./bar-height-fixture.js";
import { withReview } from "./report-fixture.js";
import { earlierValues, progress, projectLink, releaseSizes } from "./status-chart-fixture.js";

// Every chart kind in the page that the local server sends, under its own content rules.
interface Entry { label: string; tone?: string; value?: number; link?: { to?: string; at?: string; url?: string } }
interface Chart { type: string; kind: string; id: string; series?: Entry[]; blocks?: Chart[] }
interface Item { id: string; title: string; report: { blocks: Chart[] } & Record<string, unknown> }
const example = JSON.parse(await readFile(new URL("../../examples/reports/chart-kinds.json", import.meta.url), "utf8")) as { reviewId: string; items: Item[] };
const monday = JSON.parse(await readFile(new URL("../../examples/reports/monday-bundle.json", import.meta.url), "utf8")) as typeof example;
const [week, checks] = ["paperboat-week", "paperboat-checks"] as const;
const flat = (blocks: Chart[]): Chart[] => blocks.flatMap((block) => [block, ...flat(block.blocks ?? [])]);
const chartsOf = (report: string) => flat(example.items.find((item) => item.id === report)!.report.blocks).filter((block) => block.type === "chart");
const byHand = (chart: Chart) => chart.kind === "timeline" || chart.kind === "graph";
/** The charts that ChartFn draws, without the one that has no data. */
const drawn = (report: string) => chartsOf(report).filter((chart) => !byHand(chart) && chart.series!.length > 0);
const chart = (report: string, id: string) => chartsOf(report).find((one) => one.id === id)!;
// A report without a chart that ChartFn draws, to compare with.
const plain = "plain";
const status = "release-status";
const statusReport = {
  ...example, reviewId: "release-status-example", bundle: undefined,
  items: [{
    ...example.items[0]!, id: status, title: "Release status", report: { source: "Example status report", blocks: [...progress, releaseSizes, earlierValues] },
  }],
};
/** A stacked chart with one very long label between short ones. */
const long = "long-label";
const longLabel = "Payments and checkout processes of all shops in every country, with the returns of the week before";
const longChart = {
  type: "chart", kind: "stacked", id: "columns", title: "Runs by area", unit: "runs", max: 60, categories: ["Docs", longLabel, "Editor"],
  series: [{ label: "Passed", values: [12, 48, 30], tone: "ok" }, { label: "Failed", values: [1, 4, 2], tone: "danger" }],
};
const request = {
  ...example,
  items: [...example.items, {
    ...example.items[0]!, id: long, title: "A long label", report: { source: "Example weekly report", parent: week, blocks: [longChart] },
  }, {
    ...example.items[0]!, id: plain, title: "Without drawn charts",
    report: { source: "Example weekly report", parent: week, blocks: [{ type: "text", text: "Only text, a timeline and a graph." }, ...chartsOf(checks).filter(byHand)] },
  }],
};

declare const window: Window & { broken: string[]; stays?: boolean; firstBarHeight?: number };

const test = base.extend<{ reviewUrl: string; reviewRequest: { reviewId: string } }>({
  reviewRequest: [request, { option: true }],
  async reviewUrl({ page, request: api, reviewRequest }, use) {
    await withReview(page, api, reviewRequest, (url) => use(`${url}/r`));
  },
});

// Two device pixels for each one of the page, so that thin lines have pixels in their full colour.
test.use({ deviceScaleFactor: 2 });

/** Notes every broken content rule, page error and logged error or warning. */
async function watch(context: BrowserContext, page: Page) {
  await context.route(/^https:\/\/example\.com/, (route) => route.fulfill({ body: "outside" }));
  await context.addInitScript(() => {
    window.broken = [];
    document.addEventListener("securitypolicyviolation", (event) => window.broken.push(`${event.effectiveDirective} ${event.blockedURI}`));
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    // Reading the canvas back, as these tests do, makes the browser suggest an option for it.
    if (["error", "warning"].includes(message.type()) && !message.text().includes("willReadFrequently")) errors.push(message.text());
  });
  return async () => ({ broken: await page.evaluate(() => window.broken), errors: [...errors] });
}

/** Notes the scripts a page loads, and which of them hold the chart library. */
function scriptsOf(page: Page) {
  const scripts: { path: string; chart: boolean }[] = [];
  const reading: Promise<void>[] = [];
  // The page keeps its stream of events open, so the network is never idle: only the scripts count.
  let [open, last] = [0, Date.now()];
  const count = (step: number) => (request: Request) => {
    if (request.resourceType() === "script") [open, last] = [open + step, Date.now()];
  };
  page.on("request", count(1));
  page.on("requestfinished", count(-1));
  page.on("requestfailed", count(-1));
  page.on("response", (response) => {
    if (!/javascript/.test(response.headers()["content-type"] ?? "")) return;
    reading.push(response.text().then((text) => { scripts.push({ path: new URL(response.url()).pathname, chart: /getZr|zrender/.test(text) }); }));
  });
  return async () => {
    await page.waitForLoadState();
    await expect.poll(() => open === 0 && Date.now() - last > 500).toBe(true);
    await Promise.all(reading);
    return scripts;
  };
}

const figure = (page: Page, report: string, id: string) => page.locator(`[id="r-${report}--${id}"]`);

async function holdScript(page: Page, path: string | undefined) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route((address) => address.pathname === path, async (route) => {
    await gate;
    await route.continue();
  });
  return release;
}

test.describe("bar height at the chart width", () => {
  test.use({ reviewRequest: barHeightRequest });

  for (const width of [390, 1280]) {
    test(`bar height at the chart width in the page (${width})`, async ({ page, reviewUrl }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${reviewUrl}/${barHeightReport}`);
      const crowded = figure(page, barHeightReport, crowdedBars.id);
      await expect(crowded.locator(".values li:visible")).toHaveCount(crowdedBars.series.length);
      await expect(crowded.locator(".values li:visible").last()).toContainText(crowdedBars.series.at(-1)!.label);
      await expect(crowded.locator(".reason:visible")).toHaveText("Too many bars to draw here. These are the values.");
      const responsive = figure(page, barHeightReport, responsiveBars.id);
      if (width === 390) await expect(responsive.locator(".values li:visible")).toHaveCount(responsiveBars.series.length);
      else await expect(responsive.locator("canvas").first()).toBeVisible();
    });
  }

  for (const width of [390, 1280]) for (const late of [false, true]) {
    test(`bar layout ${late ? "arriving late keeps focus" : "reserves the first height"} (${width})`, async ({ page, context, reviewUrl }) => {
      const url = `${reviewUrl}/${barHeightReport}`;
      const first = await context.newPage();
      const scripts = scriptsOf(first);
      await first.goto(url);
      const loaded = await scripts();
      await first.close();
      const layout = loaded.find((script) => /\/layout-[^/]+\.js$/.test(script.path))?.path;
      const renderer = loaded.find((script) => script.chart)?.path;
      expect(layout).toBeDefined();
      expect(renderer).toBeDefined();

      await page.setViewportSize({ width, height: 900 });
      if (late) await page.clock.install();
      else await page.addInitScript(() => {
        function firstPaint() {
          const chart = document.querySelector('[id="r-bar-height--path"]');
          if (!chart) requestAnimationFrame(firstPaint);
          else window.firstBarHeight = chart.querySelector(".canvas")?.getBoundingClientRect().height ?? 0;
        }
        requestAnimationFrame(firstPaint);
      });
      const releaseLayout = await holdScript(page, layout);
      const releaseDrawing = await holdScript(page, renderer);
      const requested = page.waitForRequest((request) => new URL(request.url()).pathname === layout);
      await page.goto(url, { waitUntil: "commit" });
      const path = figure(page, barHeightReport, pathBars.id);
      const below = page.getByText("Text below the path chart");
      const top = () => below.evaluate((element) => element.getBoundingClientRect().top + window.scrollY);
      let reservedTop: number | undefined;
      try {
        await requested;
        if (late) {
          await page.clock.fastForward(10_000);
          await expect(path.getByText("Drawing the chart…")).toBeVisible();
          const link = path.locator(".fallback").getByRole("link");
          await expect(link).toHaveAttribute("href", "https://example.com/path");
          await link.focus();
          releaseLayout();
          await expect(path.locator(".canvas")).toHaveCount(1);
          await expect(link).toBeFocused();
        } else {
          await expect(below).toBeHidden();
          releaseLayout();
          await expect(path.getByText("Drawing the chart…")).toBeVisible();
          reservedTop = await top();
          expect(reservedTop).toBeGreaterThan(0);
        }
      } finally {
        releaseLayout();
        releaseDrawing();
      }
      await expect(path.locator("canvas").first()).toBeVisible();
      if (late) await expect(path.getByRole("list", { name: "Links in the chart" }).getByRole("link")).toBeFocused();
      else {
        expect(await top()).toBe(reservedTop);
        expect(await path.locator(".canvas").evaluate((canvas) => canvas.getBoundingClientRect().height)).toBe(await page.evaluate(() => window.firstBarHeight));
      }
    });
  }
});

test.describe("two reports with bars", () => {
  const [first, second] = ["first-bars", "second-bars"] as const;
  const item = barHeightRequest.items[0]!;
  const withBars = (id: string, title: string) => ({ ...item, id, title, report: { ...item.report, blocks: [pathBars] } });
  test.use({ reviewRequest: { ...barHeightRequest, items: [withBars(first, "First bars"), withBars(second, "Second bars")] } });

  /** The path of the layout part, read from a page of its own. */
  async function layoutPath(context: BrowserContext, url: string) {
    const other = await context.newPage();
    const scripts = scriptsOf(other);
    await other.goto(url);
    const path = (await scripts()).find((script) => /\/layout-[^/]+\.js$/.test(script.path))?.path;
    await other.close();
    expect(path).toBeDefined();
    return path!;
  }

  test("a failed layout request leaves the next report its bars", async ({ page, context, reviewUrl }) => {
    const layout = await layoutPath(context, `${reviewUrl}/${first}`);
    let requests = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route((address) => address.pathname === layout, async (route) => {
      if (++requests === 1) return route.abort();
      await gate;
      await route.continue();
    });
    await page.goto(`${reviewUrl}/${first}`);
    const failed = figure(page, first, pathBars.id);
    await expect(failed.getByText("This chart could not be drawn. These are its values.")).toBeVisible();
    // The report keeps its values and does not ask again.
    await page.waitForTimeout(1_000);
    await expect(failed.locator(".values li:visible")).toHaveCount(pathBars.series.length);
    expect(requests).toBe(1);

    const open = (id: string) => page.locator(`button[data-item="${id}"]`).click();
    await open(second);
    await expect(page.getByText("Loading report…")).toBeVisible();
    release();
    await expect(figure(page, second, pathBars.id).locator("canvas").first()).toBeVisible();
    expect(requests).toBe(2);
    await open(first);
    await expect(failed.locator("canvas").first()).toBeVisible();
  });

  test("a report is marked read only once it is on the page", async ({ page, context, reviewUrl }) => {
    // The page of its own opens the other report, so this one is still unread.
    const release = await holdScript(page, await layoutPath(context, `${reviewUrl}/${second}`));
    const receipts: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/read-report")) receipts.push(request.postData() ?? "");
    });
    await page.goto(`${reviewUrl}/${first}`);
    try {
      await expect(page.getByText("Loading report…")).toBeVisible();
      await page.waitForTimeout(1_000);
      expect(receipts).toEqual([]);
    } finally {
      release();
    }
    await expect(figure(page, first, pathBars.id)).toBeVisible();
    await expect.poll(() => receipts.length).toBe(1);
    expect(receipts[0]).toContain(first);
    await page.waitForTimeout(500);
    expect(receipts).toHaveLength(1);
  });
});

const TONES: Record<string, string> = { danger: "--dp-danger", warn: "--dp-warn", info: "--dp-accent", ok: "--dp-ok", neutral: "--dp-faint" };
const PALETTE = ["--dp-accent", "--dp-ok", "--dp-warn", "--dp-later"];
/** The variable a chart's entry takes its colour from. Bars without a tone share the first palette colour. */
const token = (of: Chart, index: number) => {
  const { tone } = of.series![index]!;
  return tone ? TONES[tone]! : PALETTE[of.kind === "bar" ? 0 : index % PALETTE.length]!;
};

/**
 * Where the drawing has a style variable's colour, also at the 80 % some marks are drawn with, over squares of `size` by
 * `size` device pixels: how many squares, and two of them in the canvas's own coordinates.
 */
const places = (of: Locator, name: string, size = 1) => of.evaluate((element, { variable, side }) => {
  const probe = document.createElement("i");
  document.body.append(probe);
  const channels = (name: string) => {
    probe.style.color = `var(${name})`;
    return getComputedStyle(probe).color.match(/\d+/g)!.slice(0, 3).map(Number);
  };
  const [full, ground] = [channels(variable), channels("--dp-card")];
  probe.remove();
  const looks = [full, full.map((part, channel) => part * 0.8 + ground[channel]! * 0.2)];
  const found: { x: number; y: number }[] = [];
  for (const canvas of element.querySelectorAll("canvas")) {
    const { width, height } = canvas;
    if (!width || !height) continue;
    const { data } = canvas.getContext("2d")!.getImageData(0, 0, width, height);
    const same = (x: number, y: number) => looks.some((look) => look.every((part, channel) => Math.abs(data[(y * width + x) * 4 + channel]! - part) <= 3));
    const scale = width / canvas.clientWidth;
    for (let y = 0; y + side <= height; y += side) {
      for (let x = 0; x + side <= width; x += side) {
        let all = true;
        for (let step = 0; all && step < side * side; step += 1) all = same(x + (step % side), y + Math.floor(step / side));
        if (all) found.push({ x: (x + side / 2) / scale, y: (y + side / 2) / scale });
      }
    }
  }
  return { count: found.length, middle: found[Math.floor(found.length / 2)], right: found.reduce((far, one) => (one.x > far.x ? one : far), found[0]!) };
}, { variable: name, side: size });

/** Where to point in the page to hit the mark of an entry: inside its colour, in the middle or at the far right. */
async function spot(of: Locator, name: string, pick: "middle" | "right" = "middle") {
  await of.scrollIntoViewIfNeeded();
  // An open tooltip shows the same colour.
  await still(of.page(), of);
  await expect.poll(async () => (await places(of, name, 3)).count, { message: `a mark in ${name}` }).toBeGreaterThan(0);
  const at = (await places(of, name, 3))[pick]!;
  const box = (await of.locator("canvas").first().boundingBox())!;
  return [box.x + at.x, box.y + at.y] as const;
}

/** The drawing once it has stopped moving, with the pointer away from it. */
async function still(page: Page, of: Locator): Promise<string> {
  await page.mouse.move(0, 0);
  const picture = () => of.evaluate((element) => [...element.querySelectorAll("canvas")].map((canvas) => canvas.toDataURL()).join());
  let last = "";
  await expect.poll(async () => {
    const now = await picture();
    const same = now === last;
    last = now;
    return same;
  }, { intervals: [400] }).toBe(true);
  return last;
}

/** The address a new tab gets, or undefined when none opens. */
async function opened(context: BrowserContext, act: () => Promise<void>) {
  const waiting = context.waitForEvent("page", { timeout: 3_000 }).catch(() => undefined);
  await act();
  const other = await waiting;
  await other?.waitForURL(/^http/, { timeout: 3_000 }).catch(() => undefined);
  const address = other?.url();
  await other?.close();
  return address;
}

for (const width of [1280, 390]) {
  test(`every kind is drawn at ${width}, light and dark, and breaks no content rule`, async ({ browser, context: signedIn, reviewUrl }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      viewport: { width, height: 900 }, deviceScaleFactor: 2, colorScheme: "light", storageState: await signedIn.storageState(),
    });
    const page = await context.newPage();
    const faults = await watch(context, page);
    const scripts = scriptsOf(page);

    // Timeline and graph need no chart code.
    const answer = await page.goto(`${reviewUrl}/${plain}`);
    expect(answer!.headers()["content-security-policy"]).toBe("default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    await expect(page.locator("figure[data-chart=graph]")).toBeVisible();
    expect((await scripts()).filter((script) => script.chart || /\/layout-[^/]+\.js$/.test(script.path))).toEqual([]);
    const before = await faults();

    for (const report of [week, checks]) {
      await page.goto(`${reviewUrl}/${report}`);
      await expect(page.locator("figure canvas").first()).toBeVisible();
      expect((await scripts()).some((script) => script.chart)).toBe(true);
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
        for (const one of drawn(report)) {
          const place = figure(page, report, one.id);
          for (const [index] of one.series!.entries()) {
            const name = token(one, index);
            await expect.poll(async () => (await places(place, name)).count, { message: `${one.id}, series ${index} in ${name}, ${scheme}` }).toBeGreaterThan(3);
          }
          expect.soft((await places(place, "--dp-card", 4)).count, `${one.id}, ground, ${scheme}`).toBeGreaterThan(0);
          const size = await place.evaluate((element) => {
            const [frame, canvas] = [element.querySelector(".frame")!, element.querySelector("canvas")!];
            return { canvas: canvas.clientWidth, box: canvas.closest(".canvas")!.clientWidth, content: frame.scrollWidth, frame: frame.clientWidth };
          });
          expect.soft(size.canvas, `${one.id} fills its box`).toBe(size.box);
          if (one.kind !== "stacked") expect.soft(size.content, `${one.id} fits its frame`).toBeLessThanOrEqual(size.frame);
          await still(page, place);
          await place.screenshot({ path: `test-results/charts-${one.id}-${scheme}-${width}.png` });
        }
      }
      await page.emulateMedia({ colorScheme: "light" });
      expect.soft(await page.evaluate(() => document.documentElement.scrollWidth), "the page does not scroll sideways").toBeLessThanOrEqual(width);
      if (report === week) await expect(figure(page, week, "crashes")).toContainText("No data.");
      // The app itself does the same on a page without charts.
      expect((await faults()).broken).toEqual(before.broken);
    }
    expect((await faults()).errors.filter((text) => !before.errors.includes(text))).toEqual([]);
    await context.close();
  });
}

test("a pie in half of a wide page names its parts, and on a phone it does not", async ({ browser, context: signedIn, reviewUrl }) => {
  const storageState = await signedIn.storageState();
  const { id, series } = chartsOf(week).find(({ kind }) => kind === "pie")!;
  const names = series!.map(({ label }) => label).sort();
  for (const width of [1280, 1600, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, storageState });
    try {
      // What is written on a canvas can only be noted while it is drawn.
      await context.addInitScript(() => {
        const write = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
          (this.canvas as HTMLCanvasElement).dataset.written = `${(this.canvas as HTMLCanvasElement).dataset.written ?? ""}\n${text}`;
          write.call(this, text, ...rest);
        };
      });
      const page = await context.newPage();
      await page.goto(`${reviewUrl}/${week}`);
      const pie = figure(page, week, id);
      await pie.scrollIntoViewIfNeeded();
      await still(page, pie);
      const written = new Set((await pie.locator("canvas").evaluate((canvas) => (canvas as HTMLElement).dataset.written ?? "")).split("\n"));
      expect(written, `values at ${width}`).toContain("11 PRs");
      expect(names.filter((name) => written.has(name)), `names at ${width}`).toEqual(width === 390 ? [] : names);
    } finally {
      await context.close();
    }
  }
});

test("the legend hides and shows a series with the mouse and the keyboard", async ({ page, reviewUrl }) => {
  await page.goto(`${reviewUrl}/${week}`);
  const place = figure(page, week, "open-issues");
  const [bugs, ideas] = [place.getByRole("button", { name: "Bugs" }), place.getByRole("button", { name: "Ideas" })];
  const count = async (index: number) => (await places(place, token(chart(week, "open-issues"), index))).count;
  await expect.poll(() => count(0)).toBeGreaterThan(3);
  await bugs.click();
  await expect(bugs).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => count(0)).toBe(0);
  await expect.poll(() => count(1)).toBeGreaterThan(3);
  // The last one stays and says so. It counts as disabled, so the click does not wait for it.
  await expect(place.getByText("At least one stays visible.")).toBeVisible();
  await ideas.click({ force: true });
  await expect(ideas).toHaveAttribute("aria-pressed", "true");
  await bugs.focus();
  await page.keyboard.press("Space");
  await expect(bugs).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => count(0)).toBeGreaterThan(3);
});

test("the wheel zooms a long chart only with Ctrl, and a short one never", async ({ page, reviewUrl }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.goto(`${reviewUrl}/${checks}`);
  for (const [id, zooms] of [["build-time", true], ["runs-by-day", false]] as const) {
    const place = figure(page, checks, id);
    await expect.poll(async () => (await places(place, token(chart(checks, id), 0))).count).toBeGreaterThan(3);
    await place.evaluate((element) => element.scrollIntoView({ block: "center" }));
    const before = await still(page, place);
    const top = async () => (await place.boundingBox())!.y;
    const over = async () => {
      const box = (await place.locator("canvas").first().boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
    };
    // Without Ctrl the page scrolls and the chart stays as it is.
    const start = await top();
    await over();
    await page.mouse.wheel(0, 60);
    await expect.poll(top, { message: `${id}, the page scrolls` }).not.toBe(start);
    expect(await still(page, place), `${id}, wheel alone`).toBe(before);
    await over();
    await page.keyboard.down("Control");
    for (let turn = 0; turn < 3; turn += 1) await page.mouse.wheel(0, -120);
    await page.keyboard.up("Control");
    const after = await still(page, place);
    if (zooms) expect(after, `${id}, wheel with Ctrl`).not.toBe(before);
    else expect(after, `${id}, wheel with Ctrl`).toBe(before);
  }
});

test("marks with a link open it with the main button, the middle button and Ctrl or Command", async ({ page, context, reviewUrl }) => {
  test.setTimeout(120_000);
  await watch(context, page);
  /** Marks with a link, each found by the colour of an entry. */
  const marks = [
    { report: week, id: "merged-by-area", at: 0, to: "https://example.com/paperboat/pulls?area=editor" },
    { report: week, id: "merged-by-type", at: 0, to: "https://example.com/paperboat/pulls?type=feature" },
    { report: week, id: "size-and-review", at: 0, pick: "right", to: "https://example.com/paperboat/pulls/412" },
    { report: week, id: "passed-by-system", at: 2, to: `${reviewUrl}/${checks}/a/windows-paths` },
    { report: checks, id: "check-time", at: 0, to: `${reviewUrl}/${checks}/a/browser-tests` },
  ] as const;
  for (const mark of marks) {
    const here = `${reviewUrl}/${mark.report}`;
    await page.goto(here);
    const place = figure(page, mark.report, mark.id);
    const name = token(chart(mark.report, mark.id), mark.at);
    // The first bar shares its colour with others, so its row is found by its place.
    const point = async () => {
      const [x, y] = await spot(place, name, "pick" in mark ? mark.pick : "middle");
      if (mark.id !== "merged-by-area") return [x, y] as const;
      const box = (await place.locator("canvas").first().boundingBox())!;
      return [box.x + box.width / 2, box.y + 16] as const;
    };
    const click = async (options: Parameters<Page["mouse"]["click"]>[2] = {}) => page.mouse.click(...await point(), options);
    expect(await opened(context, () => click({ button: "middle" })), `${mark.id}, middle button`).toBe(mark.to);
    expect(await opened(context, async () => {
      // On a Mac, Ctrl with the main button is a click with the right one.
      await page.keyboard.down("ControlOrMeta");
      await click();
      await page.keyboard.up("ControlOrMeta");
    }), `${mark.id}, Ctrl or Command`).toBe(mark.to);
    await expect(page).toHaveURL(here);
    if (mark.to.startsWith("https://example.com")) {
      expect(await opened(context, click), `${mark.id}, main button`).toBe(mark.to);
      continue;
    }
    // Inside the review the page stays and only its content changes.
    await page.evaluate(() => { window.stays = true; });
    await click();
    await expect(page, `${mark.id}, main button`).toHaveURL(mark.to);
    expect(await page.evaluate(() => window.stays)).toBe(true);
  }
  // A mark without a link opens nothing.
  await page.goto(`${reviewUrl}/${week}`);
  const area = figure(page, week, "merged-by-area");
  await expect(area.locator("canvas").first()).toBeVisible();
  const docs = await spot(area, token(chart(week, "merged-by-area"), 3));
  expect(await opened(context, () => page.mouse.click(...docs))).toBeUndefined();
  await expect(page).toHaveURL(`${reviewUrl}/${week}`);
});

test("the keyboard reaches each link, sees it and its mark, and opens it", async ({ page, context, reviewUrl }) => {
  await watch(context, page);
  await page.goto(`${reviewUrl}/${week}`);
  const place = figure(page, week, "merged-by-area");
  await expect.poll(async () => (await places(place, "--dp-accent")).count).toBeGreaterThan(3);
  const links = place.getByRole("list", { name: "Links in the chart" }).getByRole("listitem");
  await expect(links).toHaveCount(2);
  const [editor, sync] = [links.nth(0), links.nth(1)];
  await expect(editor).toHaveCSS("opacity", "0");
  const before = await still(page, place);
  await place.locator(".frame").focus();
  await page.keyboard.press("Tab");
  await expect(editor.getByRole("link")).toBeFocused();
  await expect(editor).toHaveCSS("opacity", "1");
  await expect(editor.getByRole("link")).toBeInViewport();
  const first = await still(page, place);
  expect(first, "the mark is shown").not.toBe(before);
  expect(await opened(context, () => page.keyboard.press("Enter"))).toBe("https://example.com/paperboat/pulls?area=editor");
  await page.keyboard.press("Tab");
  await expect(sync.getByRole("link")).toBeFocused();
  await expect(editor).toHaveCSS("opacity", "0");
  expect(await still(page, place), "the other mark is shown").not.toBe(first);

  const inside = figure(page, week, "passed-by-system").getByRole("link");
  await inside.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${reviewUrl}/${checks}/a/windows-paths`);
});

test("the values stand in for the charts when the chart code does not load", async ({ context, page, reviewUrl }) => {
  const other = await context.newPage();
  const scripts = scriptsOf(other);
  await other.goto(`${reviewUrl}/${week}`);
  await expect(figure(other, week, "merged-by-area").getByText("Drawing the chart…")).toHaveCount(0);
  const code = (await scripts()).filter((script) => script.chart).map((script) => script.path);
  expect(code).toHaveLength(1);
  await other.close();
  await page.route((url) => code.includes(url.pathname), (route) => route.abort());
  await page.goto(`${reviewUrl}/${week}`);
  for (const one of drawn(week)) {
    const place = figure(page, week, one.id);
    await expect(place.locator(".values li").first(), one.id).toBeVisible();
    await expect(place.getByText("This chart could not be drawn. These are its values."), one.id).toBeVisible();
    await expect(place.locator("canvas"), one.id).toHaveCount(0);
  }
  await expect(figure(page, week, "merged-by-area").getByRole("link").first()).toHaveAttribute("href", "https://example.com/paperboat/pulls?area=editor");
});

test("the values of a drawn chart unfold with the mouse and the keyboard, links included", async ({ page, reviewUrl }) => {
  await page.goto(`${reviewUrl}/${week}`);
  for (const one of drawn(week)) {
    const place = figure(page, week, one.id);
    await expect(place.locator("canvas").first(), one.id).toBeVisible();
    await expect(place.locator("summary"), one.id).toHaveText("Values");
    await expect(place.locator(".values"), one.id).toBeHidden();
    await place.locator("summary").click();
    await expect(place.locator(".values li").first(), one.id).toBeVisible();
    expect.soft(await place.locator(".values li").count(), one.id).toBeGreaterThanOrEqual(one.series!.length);
  }
  const place = figure(page, week, "merged-by-area");
  await expect(place.locator(".values").getByRole("link").first()).toHaveAttribute("href", "https://example.com/paperboat/pulls?area=editor");
  await place.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(place.locator(".values")).toBeHidden();
});

test("bars with a fixed end name it under the drawing", async ({ page, reviewUrl }) => {
  await page.goto(`${reviewUrl}/${week}`);
  const place = figure(page, week, "passed-by-system");
  const line = place.getByText("Scale ends at 100 %").first();
  await expect(line).toBeVisible();
  const [text, canvas] = [(await line.boundingBox())!, (await place.locator(".canvas").boundingBox())!];
  expect(text.y).toBeGreaterThanOrEqual(canvas.y + canvas.height);
  await expect(figure(page, week, "merged-by-area").getByText("Scale ends at")).toHaveCount(0);
});

/** Record the actual lines drawn, so an accessible name cannot hide a truncated canvas label. */
async function recordChartText(page: Page) {
  await page.addInitScript(() => {
    const write = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
      this.canvas.dataset.written = [this.canvas.dataset.written, text].join(" ");
      return write.call(this, text, ...rest);
    };
  });
}

test.describe("Standalone status report", () => {
  test.use({ reviewRequest: statusReport });

  for (const width of [1280, 390]) {
    test(`release-size columns scroll only when the frame is too narrow (${width})`, async ({ page, reviewUrl }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(reviewUrl.replace(/\/r$/, ""));
      const place = figure(page, status, releaseSizes.id);
      await expect(place.locator("canvas").first()).toBeVisible();
      const scrolls = await place.locator(".frame").evaluate((frame) => frame.scrollWidth > frame.clientWidth);
      expect(scrolls).toBe(width === 390);
    });

    test(`long chart names stay whole when the chart code arrives late (${width})`, async ({ page, context, reviewUrl }) => {
      const reportUrl = reviewUrl.replace(/\/r$/, "");
      const other = await context.newPage();
      const scripts = scriptsOf(other);
      await other.goto(reportUrl);
      const chartScripts = (await scripts()).filter((script) => script.chart).map((script) => script.path);
      await other.close();
      expect(chartScripts).toHaveLength(1);

      await page.setViewportSize({ width, height: 900 });
      await recordChartText(page);
      await page.clock.install();
      await watch(context, page);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      await page.route((url) => chartScripts.includes(url.pathname), async (route) => {
        await gate;
        await route.continue();
      });
      await page.goto(reportUrl, { waitUntil: "commit" });
      const project = figure(page, status, progress[1]!.id);
      const sizes = figure(page, status, releaseSizes.id);
      const top = async () => sizes.evaluate((element) => element.getBoundingClientRect().top + window.scrollY);
      let before: number;
      try {
        await expect(project.getByText("Drawing the chart…")).toBeVisible();
        before = await top();
        await page.clock.fastForward(10_000);
        await expect(project.locator(".fallback .values")).toBeVisible();
        expect(await top()).toBe(before);
      } finally {
        release();
      }

      for (const chart of progress) {
        const canvas = figure(page, status, chart.id).locator("canvas").first();
        for (const { label } of chart.series) await expect.poll(() => canvas.getAttribute("data-written"), label).toContain(label);
      }
      const columns = sizes.locator("canvas").first();
      for (const label of releaseSizes.categories) await expect.poll(() => columns.getAttribute("data-written"), label).toContain(label);
      expect(await top()).toBe(before);
      const label = progress[1]!.series[0]!.label;
      await project.locator(".frame").focus();
      await page.keyboard.press("Tab");
      await expect(project.getByRole("link", { name: `${label}: 50 %`, exact: true })).toBeFocused();
      expect(await opened(context, () => page.keyboard.press("Enter"))).toBe(projectLink);
    });

    test(`status percent charts name the fixed scale with or without a completed project (${width})`, async ({ page, reviewUrl }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(reviewUrl.replace(/\/r$/, ""));
      for (const chart of progress) {
        const place = figure(page, status, chart.id);
        await expect(place.getByText("Scale ends at 100 %").first()).toBeVisible();
        await place.getByText("Values", { exact: true }).click();
        await expect(place.locator(".values li")).toHaveCount(chart.series.length + 1);
        await expect(place.locator(".values")).toContainText(chart.series[0]!.label);
        await expect(place.getByText("A full bar is 100%")).toHaveCount(0);
      }
    });
  }
});

test.describe("Monday report", () => {
  test.use({ reviewRequest: monday });

  for (const width of [1280, 390]) {
    test(`the required comment hint fits in its field (${width})`, async ({ page, reviewUrl }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${reviewUrl}/weekly-pulse`);
      const comment = page.getByRole("region", { name: "Quarantine the flaky upload test" }).getByRole("textbox");
      await expect(comment).toHaveAttribute("placeholder", "Comment for the agent (needed for Keep it)");
      const { available, needed, lines } = await comment.evaluate((field: HTMLTextAreaElement) => {
        const style = getComputedStyle(field);
        const sample = document.createElement("div");
        sample.style.cssText = `position: absolute; visibility: hidden; width: ${field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)}px; font: ${style.font}; line-height: ${style.lineHeight}; white-space: pre-wrap;`;
        sample.textContent = field.placeholder;
        document.body.append(sample);
        const needed = sample.getBoundingClientRect().height;
        sample.remove();
        const contentHeight = field.getBoundingClientRect().height
          - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
          - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth);
        return { available: contentHeight, needed, lines: Math.round(needed / parseFloat(style.lineHeight)) };
      });
      expect(lines).toBe(width === 390 ? 2 : 1);
      expect(available).toBeGreaterThanOrEqual(needed - 0.1);
    });
  }
});

test("one very long label widens the columns of a stacked chart only so far", async ({ page, reviewUrl }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const scripts = scriptsOf(page);
  await page.goto(`${reviewUrl}/${long}`);
  const place = figure(page, long, "columns");
  await expect.poll(async () => (await places(place, "--dp-ok")).count).toBeGreaterThan(3);
  await expect.poll(async () => (await places(place, "--dp-danger")).count).toBeGreaterThan(3);
  expect((await scripts()).some((script) => /\/layout-[^/]+\.js$/.test(script.path))).toBe(false);
  const columns = 200 * longChart.categories.length;
  const width = await place.locator(".canvas").evaluate((element) => element.clientWidth);
  expect(width).toBeGreaterThanOrEqual(columns);
  // Beside the columns there is only room for the axis.
  expect(width).toBeLessThan(columns + 140);
  expect(await page.evaluate(() => document.documentElement.scrollWidth), "the page does not scroll sideways").toBeLessThanOrEqual(390);
  await still(page, place);
  await place.locator(".canvas").screenshot({ path: "test-results/charts-long-label.png" });
  await place.screenshot({ path: "test-results/charts-sideways-390.png" });
  // One line says that there is more, as long as the frame is narrower than the chart.
  const hint = place.getByText("Scroll sideways to see the whole chart");
  const heightOf = () => hint.evaluate((element) => element.getBoundingClientRect().height);
  expect(await heightOf()).toBeGreaterThan(14);
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect.poll(heightOf).toBe(0);
  await place.screenshot({ path: "test-results/charts-sideways-1600.png" });
  await page.setViewportSize({ width: 390, height: 900 });
  await expect.poll(heightOf).toBeGreaterThan(14);
  // The drawing scrolls; the legend and the values stay in view and hold the whole label.
  const summary = place.locator("summary");
  const before = (await summary.boundingBox())!.x;
  await place.locator(".frame").evaluate((element) => { element.scrollLeft = element.scrollWidth; });
  expect(await place.locator(".frame").evaluate((element) => element.scrollLeft)).toBeGreaterThan(200);
  expect((await summary.boundingBox())!.x).toBeCloseTo(before, 0);
  await summary.click();
  await expect(place.locator(".values li").filter({ hasText: longLabel })).toHaveText(`${longLabel}: 52 runs in all (Passed 48 runs, Failed 4 runs)`);
});

test.describe("earlier-value marks on the page", () => {
  test.use({ reviewRequest: statusReport });

  for (const width of [1280, 390]) for (const colorScheme of ["light", "dark"] as const) {
    test(`mark and bar coordinates agree on the first drawing (${width}, ${colorScheme})`, async ({ page, reviewUrl }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.addInitScript(() => {
        const write = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
          if (text.startsWith("69 % · was ") && this.canvas.closest("#r-release-status--earlier-values")) {
            const point = this.getTransform().transformPoint({ x, y });
            this.canvas.dataset[text.replace(/^.+was /, "value")] = JSON.stringify(point);
          }
          return write.call(this, text, x, y, ...rest);
        };
      });
      await page.goto(`${reviewUrl}/${status}`);
      const canvas = figure(page, status, earlierValues.id).locator("canvas");
      await expect(canvas).toHaveAttribute("data-value100", /./);
      const found = await canvas.evaluate((canvas) => {
        const { width, height, clientWidth, dataset } = canvas as HTMLCanvasElement;
        const { data } = (canvas as HTMLCanvasElement).getContext("2d")!.getImageData(0, 0, width, height);
        const scale = width / clientWidth;
        const probe = document.body.appendChild(document.createElement("i"));
        const colours = ["--dp-strong", "--dp-ok", "--dp-warn", "--dp-danger"].map((name) => {
          probe.style.color = `var(${name})`;
          return getComputedStyle(probe).color.match(/\d+/g)!.slice(0, 3).map(Number);
        });
        probe.remove();
        const matches = (offset: number, colour: number[]) =>
          colour.every((channel, at) => Math.abs(data[offset + at]! - channel) <= 3);
        const xPositions = (colour: number[]) => {
          const xs: number[] = [];
          for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            if (matches((y * width + x) * 4, colour)) xs.push(x);
          }
          return xs;
        };
        const reference = colours.slice(1).map(xPositions);
        const zero = Math.min(...reference[2]!);
        const ends = [zero, ...reference.map((xs) => Math.max(...xs) + 1)];
        return [0, 42, 99, 100].map((value, index) => {
          const { x, y } = JSON.parse(dataset[`value${value}`]!) as DOMPoint;
          const row = Math.round(y);
          const mark = [];
          for (let at = Math.max(0, zero - 3 * scale); at < x - 2 * scale; at++) {
            if (matches((row * width + at) * 4, colours[0]!)) mark.push(at);
          }
          const left = mark[0]!;
          const right = mark.at(-1)! + 1;
          return { value, difference: Math.abs((left + right) / 2 - ends[index]!) / scale, gap: (x - right) / scale };
        });
      });
      for (const { value, difference, gap } of found) {
        expect(difference, `position of ${value}`).toBeLessThanOrEqual(1);
        expect(gap, `clearance at ${value}`).toBeGreaterThanOrEqual(4);
      }
    });
  }
});
