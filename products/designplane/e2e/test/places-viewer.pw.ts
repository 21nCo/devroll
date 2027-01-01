// The viewer: a brand's assets, each in its places at real size.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addPlugin, checkPluginFolder } from "@designplane/core/node";
import { expect, test, type Page } from "@playwright/test";
import { color } from "./support/color.js";
import { startPlaces, type PlacesServer } from "./support/places.js";

const pebble = join(dirname(fileURLToPath(import.meta.url)), "support/pebble");
interface Plugin { places: { id: string; start?: number; whole: { width: number; height: number } }[] }

let places: PlacesServer;
let folder: string;
test.beforeEach(async () => {
  places = await startPlaces(null, "/", {});
  folder = await mkdtemp(join(tmpdir(), "designplane-e2e-viewer-"));
  await cp(pebble, join(folder, "pebble"), { recursive: true });
});
test.afterEach(async () => {
  await places.close();
  await rm(folder, { recursive: true, force: true });
});

async function change(edit: (plugin: Plugin) => void, page?: (text: string) => string): Promise<void> {
  const file = join(folder, "pebble/plugin.json");
  const plugin = JSON.parse(await readFile(file, "utf8")) as Plugin;
  edit(plugin);
  await writeFile(file, JSON.stringify(plugin));
  if (page) await writeFile(join(folder, "pebble/post.html"), page(await readFile(join(folder, "pebble/post.html"), "utf8")));
  await addPlugin(await checkPluginFolder(join(folder, "pebble")), places.root);
}

const viewer = (page: Page) => page.getByRole("main", { name: "Viewer" });
const list = (page: Page, asset = "Card") => page.getByRole("navigation", { name: `Places of the ${asset}` });
const place = (page: Page) => page.getByRole("group", { name: "Asset in a place" }).getByRole("heading");
const camera = (page: Page) => page.locator("main .layer").evaluate((layer) => getComputedStyle(layer).transform);
/** The plugin's own page in the first window. */
const inside = (page: Page) => viewer(page).locator("article").first().frameLocator("iframe").frameLocator("iframe");
const scrolled = (page: Page) => viewer(page).evaluate(({ scrollTop, scrollHeight, clientHeight }) => ({ top: scrollTop, end: scrollHeight - clientHeight }));

async function open(page: Page): Promise<string> {
  await page.goto(await places.openUrl());
  const buttons = page.getByRole("button", { name: "Open viewer" });
  await expect(buttons).toHaveCount(2);
  await expect(page.locator("article.tile").getByRole("button", { name: "Open viewer" })).toHaveCount(0);
  const before = await camera(page);
  await buttons.first().click();
  await expect(place(page)).toContainText("Pebble Post");
  await expect(inside(page).locator("body")).toBeVisible();
  return before;
}

test("opens the first asset in its first place, turns by keys, and goes back to the same view", async ({ page }) => {
  const requests = new Set<string>();
  page.on("request", (request) => { if (/^https?:/.test(request.url())) requests.add(new URL(request.url()).origin); });
  await page.setViewportSize({ width: 1440, height: 900 });
  const before = await open(page);
  await expect(place(page)).toContainText("Tern Card");
  await expect(list(page).getByRole("button")).toHaveText([/Tern Card/, /Pebble Post/, /Pebble Notes/]);
  await expect(page.getByRole("group", { name: "Colours of the places" })).toHaveCount(1);
  await expect(page.getByRole("toolbar", { name: "Canvas tools" }).getByRole("button", { name: /Comment|Select/ })).toHaveCount(2);

  await page.keyboard.press("ArrowRight");
  await expect(place(page)).toContainText("Pebble Notes");
  await page.keyboard.press("ArrowDown");
  await expect(place(page)).toContainText("Pebble Post");

  // The arrows move in the open menu, and the viewer stays.
  await list(page).getByRole("button", { name: /Tern Card/ }).press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(place(page)).toContainText("Pebble Post");
  await page.getByRole("menuitem", { name: "Badge" }).click();
  await expect(place(page)).toContainText("Pebble Notes");
  await expect(list(page, "Badge").getByRole("button")).toHaveText([/Tern Badge/, /Pebble Notes/, /Pebble Shelf/]);

  await page.keyboard.press("Escape");
  await expect(viewer(page)).toHaveCount(0);
  expect(await camera(page)).toBe(before);
  await page.getByRole("button", { name: "Open viewer" }).first().click();
  await page.getByRole("button", { name: /Back to scenes/ }).click();
  expect(await camera(page)).toBe(before);
  expect([...requests].filter((origin) => !/^http:\/\/127\.0\.0\.1:/.test(origin))).toEqual([]);
});

test("the wheel over a place scrolls the viewer to its last line, and the keys work after a click on a link in it", async ({ page }) => {
  await change((plugin) => { plugin.places[0]!.whole.height = 2400; }, (text) => text.replace("</article>", '<a href="#elsewhere" style="position:fixed;inset:0;z-index:9">A link over all of it</a></article>'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  const box = (await viewer(page).boundingBox())!;
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(middle.x, middle.y);
  await page.mouse.wheel(0, 300);
  await expect.poll(async () => (await scrolled(page)).top).toBeGreaterThan(0);
  await page.mouse.click(middle.x, middle.y);
  await expect.poll(async () => { await page.mouse.wheel(0, 700); const { top, end } = await scrolled(page); return end - top; }).toBeLessThanOrEqual(1);
  const last = (await viewer(page).locator("article .page").boundingBox())!;
  expect(last.y + last.height).toBeLessThanOrEqual(box.y + box.height);
  await expect(place(page)).toContainText("Pebble Post");

  await page.keyboard.press("ArrowRight");
  await expect(place(page)).toContainText("Pebble Notes");
  expect((await scrolled(page)).top).toBe(0);
  await page.mouse.click(middle.x, middle.y);
  await page.keyboard.press("f");
  await expect(viewer(page)).toHaveCount(0);
});

test("a window is as wide as its column at 1440 and 820 px, and dark stands beside light where both fit", async ({ page }) => {
  // A place whose picture is as wide as its column, and the column as wide as the page.
  await change(() => undefined, (text) => text.replace("article { width: 560px; }", "article { width: 100%; }").replace("height: 294px;", "aspect-ratio: 1200 / 630;"));
  const width = () => viewer(page).locator("article iframe").first().evaluate((frame: HTMLIFrameElement) => ({ page: frame.offsetWidth, room: frame.closest("main")!.clientWidth }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await page.getByRole("button", { name: "Hide the panel" }).first().click();
  for (const size of [1440, 820, 1440, 2000]) {
    await page.setViewportSize({ width: size, height: 900 });
    await expect.poll(async () => { const now = await width(); return now.page - Math.min(1200, now.room - 48); }).toBe(0);
    const { page: wide } = await width();
    await expect.poll(() => inside(page).locator(".picture img").evaluate((img) => [img.clientWidth, img.clientHeight])).toEqual([wide, Math.round(wide * 630 / 1200)]);
    expect(await viewer(page).evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
  }
  await page.getByRole("button", { name: "Both" }).click();
  const tops = () => viewer(page).locator("article").evaluateAll((all) => all.map((each) => (each as HTMLElement).offsetTop));
  await expect.poll(async () => { const [light, dark] = await tops(); return dark! > light!; }).toBe(true);
  await page.setViewportSize({ width: 3200, height: 900 });
  await expect.poll(async () => { const [light, dark] = await tops(); return dark! - light!; }).toBe(0);
});

test("a small picture starts at its `start`, and a phone's shows nothing outside its round upper corners", async ({ page }) => {
  await change((plugin) => { delete plugin.places.find(({ id }) => id === "shelf")!.start; });
  await open(page);
  await list(page).getByRole("button", { name: /Tern Card/ }).click();
  await page.getByRole("menuitem", { name: "Badge" }).click();
  const small = (name: string) => list(page, "Badge").getByRole("button", { name }).locator(".picture");
  const up = (name: string) => small(name).locator("iframe").evaluate((frame) => { const { a, f } = new DOMMatrix(getComputedStyle(frame).transform); return Math.abs(Math.round(f / a)); });
  await expect(small("Pebble Shelf").frameLocator("iframe").frameLocator("iframe").locator("body")).toBeVisible();
  expect([await up("Pebble Notes"), await up("Pebble Shelf")]).toEqual([0, 0]);
  for (const theme of ["Light", "Dark"]) {
    await page.getByRole("button", { name: theme, exact: true }).click();
    await expect(small("Pebble Shelf").frameLocator("iframe").frameLocator(`iframe`).locator(`html.${theme.toLowerCase()}`)).toBeAttached();
    const box = (await small("Pebble Shelf").boundingBox())!;
    // Just inside the picture's own round corner, and outside the phone's.
    const clip = { x: box.x + 5, y: box.y + 4, width: 1, height: 1 };
    const corner = await page.screenshot({ clip });
    const frame = small("Pebble Shelf").locator("iframe");
    await frame.evaluate((node: HTMLElement) => { node.style.visibility = "hidden"; });
    expect(corner.equals(await page.screenshot({ clip }))).toBe(true);
    await frame.evaluate((node: HTMLElement) => { node.style.visibility = ""; });
  }
  await change((plugin) => { plugin.places.find(({ id }) => id === "shelf")!.start = 100; });
  await expect.poll(() => up("Pebble Shelf")).toBe(100);
});

test("a place that is taken out while it is open gives way to the asset's first one", async ({ page }) => {
  await open(page);
  await page.keyboard.press("ArrowRight");
  await expect(place(page)).toContainText("Pebble Notes");
  await change((plugin) => { plugin.places = plugin.places.filter(({ id }) => id !== "notes"); });
  await expect(place(page)).toContainText("Pebble Post");
  await expect(list(page).getByRole("button")).toHaveText([/Tern Card/, /Pebble Post/]);
  await expect(page.getByRole("button", { name: /next place/ })).toHaveCount(0);
});

test("a picture that changes on disk changes in the large and the small picture, without a page load", async ({ page }) => {
  await open(page);
  const large = viewer(page).locator("article").first().locator("iframe");
  const small = list(page).getByRole("button", { name: "Pebble Post" }).locator(".picture iframe");
  const middleOf = async (frame: typeof large) => {
    const box = (await frame.contentFrame().locator("iframe").contentFrame().locator(".picture img").first().boundingBox())!;
    return color(page, await page.screenshot({ clip: { x: box.x + box.width / 2, y: box.y + box.height / 2, width: 1, height: 1 } }), 0, 0);
  };
  for (const frame of [large, small]) await expect.poll(() => middleOf(frame)).toEqual([31, 95, 120]);

  let loads = 0;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) loads++; });
  const card = join(places.root, "brand/card-light.svg");
  await writeFile(card, (await readFile(card, "utf8")).replaceAll("#1f5f78", "#c03010"));
  for (const frame of [large, small]) await expect.poll(() => middleOf(frame).catch(() => null), { timeout: 10_000 }).toEqual([192, 48, 16]);
  expect(loads).toBe(0);
});
