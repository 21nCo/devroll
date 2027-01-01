// The crop marks and the findings: measured on the open page of a place, drawn by the canvas above it.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { placeUrlPath, readPageInput, type PageInputMessage, type PagePart, type PlaceAddress } from "@designplane/core";
import { addPlugin, checkPluginFolder, readView } from "@designplane/core/node";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { LEFT_MESSAGE } from "../../vite/src/place-page.js";
import { localServer, startPlaces, type LocalServer, type PlacesServer } from "./support/places.js";

const pebble = join(dirname(fileURLToPath(import.meta.url)), "support/pebble");
const NOTE = "Made up for tests. Pebble does not exist.";
const CUT = "Pebble Post cuts 60 px off each side.";
const LIGHT = "Pebble Notes shows the light badge here too.";

test.describe("what the page says", () => {
  const card: PlaceAddress = { plugin: "pebble", place: "post", brand: "tern", asset: "card", theme: "light", size: "whole" };
  let canvas: LocalServer;
  let places: PlacesServer;
  test.beforeAll(async () => {
    canvas = await localServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><script>window.told = []; addEventListener('message', (event) => told.push(event.data));</script><body></body>");
    });
    places = await startPlaces(canvas.origin);
  });
  test.afterAll(async () => {
    await places?.close();
    await canvas?.close();
  });
  test.beforeEach(() => { places.hostile = null; });

  async function frame(page: Page, address: PlaceAddress = card, width = 700): Promise<void> {
    await page.goto(canvas.origin);
    await page.evaluate(({ src, width }) => {
      const frame = document.createElement("iframe");
      Object.assign(frame, { src, width: String(width), height: "800" });
      document.body.append(frame);
    }, { src: `${places.origin}${placeUrlPath(address)}&designplane=1#dp=test-nonce&parent=${encodeURIComponent(canvas.origin)}`, width });
  }
  const resize = (page: Page, width: number) => page.locator("iframe").evaluate((node, next) => { (node as HTMLIFrameElement).width = String(next); }, width);
  /** Every measurement so far, each read as the canvas reads it. */
  const said = async (page: Page) => (await page.evaluate(() => (window as unknown as { told: unknown[] }).told))
    .filter((message) => (message as { type?: unknown }).type === "marks")
    .map((message) => readPageInput(message, "test-nonce") as Extract<PageInputMessage, { type: "marks" }>);
  const parts = async (page: Page): Promise<readonly PagePart[]> => (await said(page)).at(-1)?.parts ?? [];
  const html = (style: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>Made up</title><style>* { box-sizing: border-box; margin: 0; } ${style}</style></head><body>${body}</body></html>`;
  const picture = (width: number, height: number) => `<img data-asset="card" alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}'/%3E">`;

  test("is the size of each asset, what is cut off it, and what lies over it, in both sizes of the place", async ({ page }) => {
    for (const size of ["whole", "close"] as const) {
      await frame(page, { ...card, size });
      await expect.poll(async () => (await parts(page)).length).toBe(3);
      const [badge, picture, title] = await parts(page);
      expect(badge).toMatchObject({ covers: false, corners: [24, 24, 24, 24], asset: { type: "badge", width: 48, height: 48, cut: [0, 0, 0, 0] } });
      expect(picture).toMatchObject({ width: 560, height: 294, covers: false, corners: [12, 12, 12, 12], tag: "end", asset: { type: "card" } });
      expect(title).toMatchObject({ covers: true, asset: null, corners: [4, 4, 4, 4], x: picture!.x + 12 });
      expect(title!.y + title!.height).toBeCloseTo(picture!.y + 294 - 12, 1);
    }
  });

  test("follows the width: an element that follows it has two sizes, a fixed one the same twice", async ({ page }) => {
    places.hostile = html(".wide { position: relative; width: 100%; height: 100px; overflow: hidden; border-radius: 18px 18px 0 0; } .wide img { width: 100%; height: 100%; object-fit: cover; } .fixed img { width: 200px; height: 50px; }",
      `<div class="wide">${picture(1200, 300)}</div><div class="fixed">${picture(400, 100)}</div>`);
    await frame(page, card, 400);
    await expect.poll(async () => (await parts(page)).map(({ width }) => width)).toEqual([400, 200]);
    const [wide, fixed] = await parts(page);
    // 1200 × 300 over 400 × 100, so nothing is cut; the upper two corners are round.
    expect(wide!.asset!.cut.every((cut) => cut < 0.001)).toBe(true);
    expect(wide!.corners).toEqual([18, 18, 0, 0]);
    expect(fixed!.corners).toEqual([0, 0, 0, 0]);
    await resize(page, 300);
    await expect.poll(async () => (await parts(page)).map(({ width }) => width)).toEqual([300, 200]);
    const [, right, , left] = (await parts(page))[0]!.asset!.cut;
    expect(right).toBeCloseTo(0.125, 3);
    expect(left).toBeCloseTo(0.125, 3);
  });

  test("a picture over another one is one part, and a list that ends over a picture cuts nothing off it", async ({ page }) => {
    places.hostile = html(".face { position: absolute; left: 20px; top: 60px; padding: 4px; border-radius: 50%; } .face img { display: block; width: 72px; height: 72px; border-radius: 50%; } .list { position: absolute; top: 200px; height: 100px; width: 300px; overflow: hidden; } .list img { display: block; margin-top: 40px; width: 200px; height: 100px; }",
      `<div class="face" data-covers data-tag="beside">${picture(100, 100)}</div><div class="list">${picture(400, 200)}</div>`);
    await frame(page);
    await expect.poll(async () => (await parts(page)).length).toBe(2);
    const [face, listed] = await parts(page);
    expect(face).toMatchObject({ x: 20, y: 60, width: 80, height: 80, corners: [40, 40, 40, 40], covers: true, tag: "beside", asset: { width: 72, height: 72 } });
    expect(listed).toMatchObject({ width: 200, height: 100, asset: { cut: [0, 0, 0, 0] } });
  });

  test("ends when the page was left", async ({ page }) => {
    await frame(page);
    await expect.poll(async () => (await parts(page)).length).toBe(3);
    const outer = page.frames().find((each) => each.url().includes("dp=test-nonce"))!;
    await outer.evaluate(() => { document.querySelector("iframe")!.src = "/src/design/assets.json"; });
    await expect(page.frameLocator("iframe").getByText(LEFT_MESSAGE)).toBeVisible();
    await expect.poll(() => parts(page)).toEqual([]);
    const { length } = await said(page);
    await resize(page, 500);
    await page.waitForTimeout(500);
    expect(await said(page)).toHaveLength(length);
  });

  test("is cut short for a page that marks a thousand elements, and leaves out a size without sense", async ({ page }) => {
    places.hostile = html(".far { position: absolute; left: 0; top: 0; width: 9000000px; height: 20px; } .none { width: 0; } .deep { overflow: hidden; } b { display: inline-block; }",
      `<b class="far" data-covers></b><b class="none" data-covers></b>${'<p data-covers>x</p>'.repeat(5)}${'<div class="deep">'.repeat(200)}<i data-covers>x</i>${"</div>".repeat(200)}${'<b data-covers>x</b>'.repeat(1000)}`);
    await frame(page);
    await expect.poll(async () => (await parts(page)).length).toBe(100);
    expect((await parts(page)).every(({ width }) => width <= 700)).toBe(true);
    const before = Date.now();
    for (const width of [600, 500, 400]) await resize(page, width);
    await expect.poll(async () => Math.round((await parts(page))[0]!.width)).toBe(400);
    expect(Date.now() - before).toBeLessThan(3000);
  });
});

test.describe("what the canvas draws", () => {
  let places: PlacesServer;
  let folder: string;
  test.beforeEach(async () => {
    places = await startPlaces(null);
    folder = await mkdtemp(join(tmpdir(), "designplane-e2e-marks-"));
    await cp(pebble, join(folder, "pebble"), { recursive: true });
  });
  test.afterEach(async () => {
    await places.close();
    await rm(folder, { recursive: true, force: true });
  });

  interface Plugin { assets: { id: string; marks?: object[] }[]; places: { id: string; sentence: string; finding?: { text: string }; shows: string[]; viewer: Record<string, number> }[] }
  async function change(edit: (plugin: Plugin) => void, pages: Record<string, (text: string) => string> = {}): Promise<void> {
    const file = join(folder, "pebble/plugin.json");
    const plugin = JSON.parse(await readFile(file, "utf8")) as Plugin;
    edit(plugin);
    await writeFile(file, JSON.stringify(plugin));
    for (const [name, write] of Object.entries(pages)) await writeFile(join(folder, "pebble", name), write(await readFile(join(folder, "pebble", name), "utf8")));
    await addPlugin(await checkPluginFolder(join(folder, "pebble")), places.root);
  }
  const canvas = (page: Page) => page.getByRole("main", { name: "Canvas" });
  const viewer = (page: Page) => page.getByRole("main", { name: "Viewer" });
  const bar = (page: Page) => page.getByRole("group", { name: "Asset in a place" });
  const window = (page: Page, place: string, theme = "Light") => canvas(page).locator(`article[aria-label^="Tern · Pebble ${place} "][aria-label$="${theme}"]`);
  const marksButton = (page: Page, shown: boolean) => page.getByRole("button", { name: `${shown ? "Hide" : "Show"} the crop and safe areas (G)` }).first();
  async function open(page: Page): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(await places.openUrl());
    await expect(page.getByRole("button", { name: "Open viewer" })).toHaveCount(2);
  }
  async function box(of: Locator) { const found = await of.boundingBox(); if (!found) throw new Error("Nothing is drawn there"); return found; }
  type Box = Awaited<ReturnType<typeof box>>;
  const apart = (one: Box, other: Box) => one.x + one.width <= other.x + 0.5 || other.x + other.width <= one.x + 0.5 || one.y + one.height <= other.y + 0.5 || other.y + other.height <= one.y + 0.5;
  const inside = (page: Page) => viewer(page).locator("article").first().frameLocator("iframe").frameLocator("iframe");

  test("marks lie on the pictures at two widths, and the choice stays after a reload beside the colours", async ({ page }) => {
    const requests = new Set<string>();
    page.on("request", (request) => { if (/^https?:/.test(request.url())) requests.add(new URL(request.url()).origin); });
    await change(() => undefined, { "post.html": (text) => text.replace("article { width: 560px; }", "article { width: 100%; }").replace("height: 294px;", "aspect-ratio: 1200 / 630;").replaceAll("48px", "64px") });
    await open(page);
    await page.getByRole("button", { name: "Open viewer" }).first().click();
    await expect(viewer(page).locator(".part")).toHaveCount(0);
    await page.keyboard.press("g");
    await expect(marksButton(page, true)).toHaveAttribute("aria-pressed", "true");
    const mark = (type: string) => viewer(page).locator(`.part[data-asset="${type}"]`);
    const widths: number[][] = [];
    for (const width of [1440, 1000]) {
      await page.setViewportSize({ width, height: 900 });
      const sizes: number[] = [];
      for (const type of ["badge", "card"]) {
        const picture = inside(page).locator(`img[data-asset="${type}"]`);
        await expect.poll(async () => {
          const [drawn, real] = [await box(mark(type)), await box(picture)];
          return Math.max(Math.abs(drawn.x + 3 - real.x), Math.abs(drawn.y + 3 - real.y), Math.abs(drawn.width - 6 - real.width), Math.abs(drawn.height - 6 - real.height));
        }).toBeLessThan(1);
        const real = await box(picture);
        await expect(viewer(page).locator(".tag").filter({ hasText: `${Math.round(real.width)} × ${Math.round(real.height)}` })).toHaveCount(1);
        sizes.push(real.width);
      }
      widths.push(sizes);
    }
    expect(widths[0]![0]).toBe(widths[1]![0]);
    expect(widths[0]![1]).toBeGreaterThan(widths[1]![1]!);

    await page.getByRole("button", { name: "Dark", exact: true }).click();
    await expect.poll(async () => readView(places.root)).toMatchObject({ placeTheme: "dark", placeMarks: true });
    await page.reload();
    await expect(canvas(page).getByRole("button", { name: "Dark", pressed: true }).first()).toBeVisible();
    await expect(window(page, "Post", "Dark").locator('.part[data-asset="card"]')).toBeVisible();
    await marksButton(page, true).click();
    await expect(canvas(page).locator(".part")).toHaveCount(0);
    await expect.poll(async () => (await readView(places.root)).placeMarks).toBe(false);
    expect([...requests].filter((origin) => !/^http:\/\/127\.0\.0\.1:/.test(origin))).toEqual([]);
    expect(requests.size).toBeLessThanOrEqual(2);
  });

  test("each size tag stands where the page says, and over nothing", async ({ page }) => {
    const tags = (page: Page) => viewer(page).locator(".tag");
    const place = (name: string) => bar(page).getByRole("heading", { name });
    // The title now reaches over the lower edge of the picture, at its left.
    await change((plugin) => { plugin.places.find(({ id }) => id === "post")!.shows = ["card", "code-card", "sign", "badge"]; }, {
      "post.html": (text) => text.replaceAll("48px", "64px").replace("overflow: hidden; height: 294px", "height: 294px").replace("left: 12px; bottom: 12px; max-width: 90%", "left: 0; bottom: -20px; max-width: 40%"),
    });
    await open(page);
    await page.getByRole("button", { name: "Open viewer" }).first().click();
    await page.keyboard.press("g");
    const check = async (type: string, where: "end" | "beside" | "above" | "below" | "none") => {
      const picture = viewer(page).locator(`.part[data-asset="${type}"]`);
      await expect(picture).toBeVisible();
      const real = await box(inside(page).locator(`img[data-asset="${type}"]`));
      const tag = tags(page).filter({ hasText: new RegExp(`^${Math.round(real.width)} × ${Math.round(real.height)}`) });
      if (where === "none") return expect(tag).toHaveCount(0);
      const at = await box(tag);
      if (where === "beside") expect([at.x - real.x - real.width, real.y + real.height - at.y - at.height].map(Math.round)).toEqual([3, 0]);
      if (where === "above") expect([at.x - real.x, real.y - at.y - at.height].map(Math.round)).toEqual([0, 3]);
      if (where === "end") expect([at.x + at.width - real.x - real.width, at.y - real.y - real.height].map(Math.round)).toEqual([0, 3]);
      if (where === "below") expect(Math.round(at.y - real.y - real.height)).toBe(3);
      const others = await Promise.all([...await viewer(page).locator(".part").all(), ...await tags(page).all()].map(box));
      expect(others.filter((other) => !apart(at, { ...other, x: other.x + 3, y: other.y + 3, width: other.width - 6, height: other.height - 6 }))).toHaveLength(1);
      // A text never reaches out of its tag.
      expect(await tag.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    };
    await check("card", "end");
    await check("badge", "below");
    // Without a word from the page the tag stands below, right of the title that lies there.
    await change(() => undefined, { "post.html": (text) => text.replace(' data-tag="end"', "") });
    await expect.poll(async () => {
      const [tag, cover] = await Promise.all([
        tags(page).filter({ hasText: "560 × 294" }).boundingBox(),
        viewer(page).locator(".part.hatched").boundingBox(),
      ]);
      return tag && cover ? Math.round(tag.x - cover.x - cover.width) : null;
    }).toBe(0);
    await check("card", "below");
    await change(() => undefined, { "post.html": (text) => text.replace('class="picture"', 'class="picture" data-tag="none"') });
    await expect(tags(page).filter({ hasText: "560 × 294" })).toHaveCount(0);
    await check("card", "none");

    await page.keyboard.press("ArrowRight");
    await expect(place("Pebble Notes")).toBeVisible();
    await check("card", "beside");
    // 16 px wide: an outline, and no tag.
    await check("badge", "none");
    await page.getByRole("navigation", { name: "Places of the Card" }).getByRole("button", { name: /Tern Card/ }).click();
    await page.getByRole("menuitem", { name: "Badge" }).click();
    await page.keyboard.press("ArrowRight");
    await expect(place("Pebble Shelf")).toBeVisible();
    await check("badge", "above");
  });

  test("a note about the marks does not reach the next asset, and a mark lies at its numbers", async ({ page }) => {
    await change((plugin) => {
      const label = "Everything outside of this circle is gone in the lists of the shore";
      for (const { id, ...type } of plugin.assets) if (id === "badge") Object.assign(plugin.assets.find((each) => each.id === id)!, type, { marks: [{ label, kind: "keep", x: 0, y: 0, width: 48, height: 48, radius: 24 }] });
    });
    await open(page);
    await page.getByRole("button", { name: "Both" }).first().click();
    await marksButton(page, false).click();
    const notes = canvas(page).getByRole("list", { name: "What the marks mean" });
    // Two cards, the badge for light and for dark, and the one card of the other brand.
    await expect(notes).toHaveCount(5);
    const assets = canvas(page).locator("article:has(.asset-title)");
    const count = await assets.count();
    for (let index = 0; index < count; index += 1) {
      const note = assets.nth(index).locator("ul");
      if (await note.count() === 0) continue;
      for (let other = 0; other < count; other += 1) if (other !== index) expect(apart(await box(note), await box(assets.nth(other)))).toBe(true);
    }
    const card = assets.first();
    const [picture, cut] = [await box(card.locator(".page")), await box(card.locator("rect.cut"))];
    const zoom = picture.width / 1200;
    // The line around the mark is drawn half outside of it.
    expect(Math.abs(cut.x + cut.width / 2 - picture.x - 30 * zoom)).toBeLessThan(2);
    expect(Math.abs(cut.y + cut.height / 2 - picture.y - picture.height / 2)).toBeLessThan(2);
  });

  test("a finding stands under its window and in the viewer's bar, as text, and is nothing to fix", async ({ page }) => {
    await change((plugin) => { plugin.places[0]!.sentence = 'Cut <b>at its sides</b> <img src="x">'; });
    await open(page);
    const finding = (place: string, theme?: string) => window(page, place, theme).locator(".finding");
    await expect(finding("Post")).toHaveText(CUT);
    const [note, frame] = [await box(finding("Post")), await box(window(page, "Post").locator(".page"))];
    expect(note.y).toBeGreaterThanOrEqual(frame.y + frame.height);
    await expect(finding("Notes")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Nothing to fix" })).toBeVisible();
    await page.getByRole("button", { name: "Both" }).first().click();
    await expect(finding("Notes", "Dark")).toHaveText(LIGHT);
    await expect(finding("Notes", "Light")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Nothing to fix" })).toBeVisible();

    await page.getByRole("button", { name: "Light", exact: true }).first().click();
    await page.getByRole("button", { name: "Open viewer" }).first().click();
    await expect(bar(page).locator(".finding")).toHaveText(CUT);
    await expect(bar(page).locator(".line > span")).toHaveText(['Cut <b>at its sides</b> <img src="x">', NOTE]);
    await expect(viewer(page).locator(".finding")).toHaveCount(0);
    await page.keyboard.press("ArrowRight");
    await expect(bar(page).locator(".line > span").first()).toHaveText("The picture is shown whole, under the title.");
    await expect(bar(page).locator(".finding")).toHaveCount(0);
    await page.getByRole("button", { name: "Dark", exact: true }).click();
    await expect(bar(page).locator(".finding")).toHaveText(LIGHT);
  });

  test("a place that is taken out takes its rule, finding and marks with it, and the others keep theirs", async ({ page }) => {
    await change((plugin) => { plugin.places.find(({ id }) => id === "notes")!.finding!.text = LIGHT; });
    await open(page);
    await page.getByRole("button", { name: "Dark", exact: true }).first().click();
    await marksButton(page, false).click();
    const notes = canvas(page).getByRole("list", { name: "What the marks mean" }).first();
    await expect(notes.getByRole("listitem")).toHaveText(["A small card shows only this square", "Cut in Pebble Post", "Under the title"]);
    await expect(canvas(page).getByText(CUT)).toHaveCount(2);
    await change((plugin) => { plugin.places = plugin.places.filter(({ id }) => id !== "post"); });
    await expect(notes.getByRole("listitem")).toHaveText(["A small card shows only this square"]);
    await expect(canvas(page).getByText(CUT)).toHaveCount(0);
    await expect(canvas(page).getByText(LIGHT)).toHaveCount(1);
    await expect(window(page, "Notes", "Dark").locator('.part[data-asset="card"]')).toBeVisible();
    await page.getByRole("button", { name: "Open viewer" }).first().click();
    await expect(bar(page).locator(".line > span").first()).toHaveText("The picture is shown whole, under the title.");
  });
});
