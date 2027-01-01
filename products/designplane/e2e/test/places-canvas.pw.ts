// The places of a plugin as tiles of the canvas, beside a project's own frames.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addPlugin, changeView, checkPluginFolder, switchPluginOff } from "@designplane/core/node";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { LEFT_MESSAGE } from "../../vite/src/place-page.js";
import { localServer, startPlaces } from "./support/places.js";
import { copyExample, type ProjectCopy, type RunningServer } from "./support/project.js";

const support = join(dirname(fileURLToPath(import.meta.url)), "support");
const SLOW = { timeout: 60_000 };
const POST = "Tern · Pebble Post";

const tile = (page: Page, name: string, width: number, theme: "Light" | "Dark" = "Light") => page.locator(`article.tile[aria-label="${name} · ${width} · ${theme}"]`);
/** The plugin's own page in a tile: a frame in the frame of the outer page. */
const placeIn = (box: Locator) => box.frameLocator("iframe").frameLocator("iframe");
const brandTiles = (page: Page) => page.locator('article.tile[aria-label*=" · Pebble "]');
const view = (page: Page) => page.locator("main .layer").evaluate((layer) => {
  const { a, e, f } = new DOMMatrix(getComputedStyle(layer).transform);
  return { zoom: a, x: e, y: f };
});

/** Brings a place into view from the list of pages, and waits until its page is there. */
async function show(page: Page, box: Locator): Promise<void> {
  await expect(async () => {
    await page.getByRole("navigation", { name: "Pages and frames" }).getByRole("button", { name: "Tern" }).click();
    await expect(placeIn(box).locator("body")).toBeVisible({ timeout: 5000 });
  }).toPass(SLOW);
  await expect(box.locator(".state, .banner")).toHaveCount(0);
  await expect(page.locator("main .layer")).not.toContainClass("still");
}

test.describe("beside a project's frames", () => {
  let project: ProjectCopy;
  let server: RunningServer;
  let download: string;
  const list = () => join(project.home, ".config/devroll/designplane-plugins.json");
  const add = async () => addPlugin(await checkPluginFolder(download), project.root, list());
  const assets = () => join(project.framesDirectory, "assets.json");

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    project = await copyExample("svelte", ["hero", "nav"]);
    await cp(join(support, "pebble-project/brand"), join(project.root, "brand"), { recursive: true });
    download = join(await mkdtemp(join(tmpdir(), "designplane-e2e-download-")), "pebble");
    server = await project.start();
    // A new copy's dev server prepares its packages at the first load, and a page loaded meanwhile can mix two versions
    // of them. These tests are not about that, so they start once a page has come whole.
    const page = await browser.newPage();
    await expect(async () => {
      await page.goto(`${server.devOrigin}/__designplane/screen/landing`);
      await expect(page.getByText("Start free").first()).toBeVisible({ timeout: 5000 });
      await page.waitForLoadState("networkidle");
    }).toPass(SLOW);
    await page.close();
  });
  test.afterAll(async () => {
    await project?.remove();
    if (download) await rm(dirname(download), { recursive: true, force: true });
  });
  test.beforeEach(async () => {
    await rm(download, { recursive: true, force: true });
    await cp(join(support, "pebble"), download, { recursive: true });
    await cp(join(support, "pebble-project/assets.json"), assets());
    await add();
    await changeView(project.root, { placeTheme: "both" });
  });

  async function open(page: Page): Promise<string[]> {
    const requests: string[] = [];
    page.on("request", (request) => { if (/^(?:https?|wss?):/.test(request.url())) requests.push(new URL(request.url()).origin); });
    await page.goto(server.openUrl);
    await expect(tile(page, POST, 1200)).toBeAttached(SLOW);
    return requests;
  }

  test("each place is there in light and dark at its named size, and loads only from this project", async ({ page }) => {
    const requests = await open(page);
    await expect(brandTiles(page)).toHaveCount(10);
    // The project's own frames still have widths to choose.
    await expect(page.getByRole("group", { name: "Widths on the canvas" })).toBeVisible();
    for (const theme of ["Light", "Dark"] as const) {
      const box = tile(page, POST, 1200, theme);
      await show(page, box);
      expect(await placeIn(box).locator("html").getAttribute("class")).toContain(theme.toLowerCase());
      expect(await box.locator(".page").evaluate((element: HTMLElement) => [element.offsetWidth, element.offsetHeight])).toEqual([1200, 760]);
      await expect(box.frameLocator("iframe").locator("iframe")).toHaveAttribute("sandbox", "allow-same-origin");
    }
    expect(await tile(page, "Tern · Pebble Shelf", 390).locator(".page").evaluate((element) => getComputedStyle(element).borderTopLeftRadius)).toBe("44px");
    // The page of the whole screen is what it was: a place is no frame.
    const whole = page.locator('article.tile[aria-label="Landing · 390"]').frameLocator("iframe");
    await page.getByRole("navigation", { name: "Pages and frames" }).getByRole("button", { name: "Landing" }).click();
    await expect(whole.getByText("Start free").first()).toBeVisible(SLOW);
    expect(await whole.locator("body").innerText()).not.toContain("Pebble");
    const allowed = [server.devOrigin, server.canvasOrigin].flatMap((origin) => [origin, origin.replace("http", "ws")]);
    expect([...new Set(requests)].filter((origin) => !allowed.includes(origin))).toEqual([]);
  });

  test("a longer page is cut at the named height and moves nothing", async ({ page }) => {
    await writeFile(join(download, "post.html"), (await readFile(join(download, "post.html"), "utf8")).replace("</article>", '<div style="height:3000px">Long</div></article>'));
    await add();
    await open(page);
    const box = tile(page, POST, 1200);
    const heights = () => brandTiles(page).locator(".page").evaluateAll((pages) => pages.map((each) => (each as HTMLElement).offsetHeight));
    const named = [760, 700, 760, 700, 844, 844, 760, 700, 760, 700];
    expect(await heights()).toEqual(named);
    await show(page, box);
    await expect(placeIn(box).getByText("Long", { exact: true })).toBeAttached();
    expect(await heights()).toEqual(named);
  });

  test("scrolling, zooming, Space and the canvas's keys work over a place, F opens the viewer, and comments do not reach it", async ({ page }) => {
    await open(page);
    const box = tile(page, POST, 1200);
    await show(page, box);
    const at = (await box.locator(".page").boundingBox())!;
    const middle = { x: at.x + at.width / 2, y: at.y + Math.min(at.height / 2, 200) };
    await page.mouse.move(middle.x, middle.y);

    // The pages take the pointer again a moment after the canvas stood still; a step in that moment is lost.
    await page.waitForTimeout(300);
    const start = await view(page);
    await page.mouse.wheel(0, 60);
    await expect.poll(async () => Math.round((await view(page)).y - start.y)).toBe(-60);
    await expect(page.locator("main .layer")).not.toContainClass("still");
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -60);
    await page.keyboard.up("Control");
    await expect.poll(async () => (await view(page)).zoom).toBeGreaterThan(start.zoom);
    await expect(page.locator("main .layer")).not.toContainClass("still");

    await page.mouse.click(middle.x, middle.y);
    await expect(box).toContainClass("active");
    const before = await view(page);
    await page.keyboard.down("Space");
    await expect(page.locator("main")).toContainClass("panning");
    await page.mouse.down();
    await page.mouse.move(middle.x + 50, middle.y + 30, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up("Space");
    await expect.poll(async () => Math.round((await view(page)).x - before.x)).toBe(50);

    const kept = await view(page);
    await page.keyboard.press("f");
    await expect(page.getByRole("group", { name: "Asset in a place" }).getByRole("heading", { name: /Pebble Post/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(box).toBeAttached();
    expect(await view(page)).toEqual(kept);
    await page.keyboard.press("Shift+Digit0");
    await expect.poll(async () => (await view(page)).zoom).toBe(1);

    await page.keyboard.press("c");
    await expect(page.getByText("Click an element in any tile to comment on it")).toBeVisible();
    // The canvas was built again when the viewer closed: a click counts once the place's page has answered.
    await expect(box.locator("iframe")).not.toContainClass("inert");
    const picker = box.frameLocator("iframe");
    await expect(picker.locator('[data-role="pick-layer"][data-active]')).toBeAttached();
    const now = (await box.locator(".page").boundingBox())!;
    const point = { x: Math.max(now.x, 340) + 60, y: Math.max(now.y, 80) + 60 };
    await page.mouse.move(point.x, point.y);
    await expect(picker.locator('[data-role="pick-hover"]')).toBeVisible();
    await page.mouse.click(point.x, point.y);
    await expect(page.getByRole("textbox", { name: "Comment" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("textbox", { name: "Comment" })).toHaveCount(0);
  });

  test("a change to an asset, to assets.json and a plugin added again show by themselves; the download alone does not", async ({ page }) => {
    await open(page);
    const box = tile(page, POST, 1200);
    await show(page, box);
    const src = () => box.locator("iframe").getAttribute("src");
    const picture = () => placeIn(box).locator(".picture img").getAttribute("src");

    const old = await picture();
    const card = join(project.root, "brand/card-light.svg");
    const drawing = await readFile(card, "utf8");
    await writeFile(card, drawing.replace("</svg>", '<circle cx="600" cy="300" r="90"/></svg>'));
    await expect.poll(picture, SLOW).not.toBe(old);
    await writeFile(card, drawing);
    await expect.poll(picture, SLOW).toBe(old);

    await writeFile(assets(), (await readFile(assets(), "utf8")).replace("Tern: maps for long walks", "Tern: a new title"));
    await expect(placeIn(box).getByText("Tern: a new title").first()).toBeVisible(SLOW);

    const page1 = join(download, "post.html");
    await writeFile(page1, (await readFile(page1, "utf8")).replace("Another post of the shore.", "A changed plugin."));
    const loaded = await src();
    await page.waitForTimeout(2000);
    expect(await src()).toBe(loaded);
    await add();
    await expect(placeIn(box).getByText("A changed plugin.")).toBeVisible(SLOW);
    await expect(page.locator("main").getByText(LEFT_MESSAGE)).toHaveCount(0);
    await expect(box.frameLocator("iframe").getByText(LEFT_MESSAGE)).toHaveCount(0);

    // One place out: the others stay as they are.
    const file = join(download, "plugin.json");
    const plugin = JSON.parse(await readFile(file, "utf8")) as { places: { id: string }[] };
    plugin.places = plugin.places.filter(({ id }) => id !== "notes");
    await writeFile(file, JSON.stringify(plugin));
    await add();
    await expect(page.locator('article.tile[aria-label*="Pebble Notes"]')).toHaveCount(0, SLOW);
    await expect(brandTiles(page)).toHaveCount(6);
    await switchPluginOff("pebble", project.root, list());
    await expect(brandTiles(page)).toHaveCount(0, SLOW);
    await expect(page.locator('article.tile[aria-label="hero · 1440"]')).toBeAttached();
  });

  test("a broken assets.json gives a message, and the frames stay", async ({ page }) => {
    await open(page);
    await writeFile(assets(), "{");
    await expect(brandTiles(page)).toHaveCount(0, SLOW);
    const button = page.getByRole("button", { name: /to fix$/ });
    await button.click();
    await expect(page.getByRole("region", { name: "What the check found" })).toContainText("assets.json is not valid JSON.", SLOW);
    const hero = page.locator('article.tile[aria-label="hero · 1440"]');
    await expect(hero).toBeAttached();
    await page.getByRole("navigation", { name: "Pages and frames" }).getByRole("button", { name: "hero", exact: true }).click();
    await expect(hero.frameLocator("iframe").locator("h1").first()).toBeVisible(SLOW);
  });
});

test("a hostile page in a tile runs nothing and fetches nothing", async ({ page }) => {
  const elsewhere = await localServer((_request, response) => response.end("elsewhere"));
  const places = await startPlaces(null);
  try {
    const hostile = `<!doctype html><title>Hostile</title><h1>Hostile</h1><script>document.documentElement.dataset.ran = "yes"; fetch("${elsewhere.origin}/script");</script><img alt="" src="${elsewhere.origin}/picture.svg"><iframe src="${elsewhere.origin}/frame"></iframe>`;
    places.hostile = hostile;
    await page.goto(await places.openUrl());
    const box = tile(page, POST, 1200);
    await show(page, box);
    await expect(placeIn(box).getByRole("heading", { name: "Hostile" })).toBeVisible();
    await page.waitForTimeout(700);
    expect(await placeIn(box).locator("html").getAttribute("data-ran")).toBeNull();
    expect(elsewhere.requests).toEqual([]);

    // The same page in the same tile, without its locks: the test would see it.
    places.open = { rule: true, sandbox: true };
    await box.getByRole("button", { name: "Reload" }).evaluate((button: HTMLElement) => button.click());
    await expect(placeIn(box).locator("html")).toHaveAttribute("data-ran", "yes");
    await expect.poll(() => elsewhere.requests).toContain("/picture.svg");
  } finally {
    await places.close();
    await elsewhere.close();
  }
});
