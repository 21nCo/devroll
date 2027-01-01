import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addPlugin, checkPluginFolder, readView, switchPluginOff } from "@designplane/core/node";
import { expect, test } from "@playwright/test";
import { startPlaces } from "./support/places.js";

const pebble = join(dirname(fileURLToPath(import.meta.url)), "support/pebble");

test("fits and labels the first brand, shares its colour switcher, and hides fixed widths", async ({ page }) => {
  const places = await startPlaces(null);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(await places.openUrl());
    const canvas = page.getByRole("main", { name: "Canvas" });
    const switches = canvas.getByRole("group", { name: "Colours of the places" });
    const widths = page.getByRole("group", { name: "Widths on the canvas" });
    const board = canvas.getByRole("heading", { name: "Assets" });
    await expect(switches).toHaveCount(2);
    await expect(board).toHaveCount(2);
    await expect(canvas.getByText("Made up for tests. Pebble does not exist.")).toHaveCount(2);
    await expect(widths).toHaveCount(0);

    const firstScene = canvas.getByRole("heading", { name: "Pebble Post and Pebble Notes" }).first();
    const zoom = () => canvas.locator(".layer").evaluate((node) => new DOMMatrix(getComputedStyle(node).transform).a);
    await expect(firstScene).toBeInViewport();
    const wide = await zoom();
    await page.setViewportSize({ width: 820, height: 900 });
    await expect.poll(zoom).toBeLessThan(wide);
    await expect(firstScene).toBeInViewport();

    await switches.first().getByRole("button", { name: "Dark" }).click();
    await expect(switches.last().getByRole("button", { name: "Dark", pressed: true })).toBeVisible();
    await expect(canvas.locator('article[aria-label^="Tern · Pebble "][aria-label$=" · Dark"]')).toHaveCount(3);
    await expect(canvas.locator('article[aria-label^="Tern · Pebble "][aria-label$=" · Light"]')).toHaveCount(0);
    await expect.poll(async () => (await readView(places.root)).placeTheme).toBe("dark");
    await page.reload();
    await expect(switches.first().getByRole("button", { name: "Dark", pressed: true })).toBeVisible();

    await switchPluginOff("pebble", places.root);
    await expect(switches).toHaveCount(0);
    await expect(widths).toBeVisible();
  } finally {
    await places.close();
  }
});

test("a change of colours keeps the brand whose switch was pressed where it is on the screen", async ({ page }) => {
  const places = await startPlaces(null);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(await places.openUrl());
    const canvas = page.getByRole("main", { name: "Canvas" });
    const change = async (brand: string, from: string, to: string) => {
      const name = canvas.getByRole("heading", { name: brand, exact: true });
      const row = name.locator("..");
      const at = async () => {
        const { x, y } = (await name.boundingBox())!;
        return { x, y, zoom: await canvas.locator(".layer").evaluate((node) => new DOMMatrix(getComputedStyle(node).transform).a) };
      };
      await expect(row.getByRole("button", { name: from, pressed: true })).toBeVisible();
      await expect(name).toBeInViewport();
      const before = await at();
      await row.getByRole("button", { name: to, exact: true }).click();
      await expect(row.getByRole("button", { name: to, pressed: true })).toBeAttached();
      // Also once the canvas counts as still again and the new windows have begun to load.
      for (const wait of [0, 500]) {
        await page.waitForTimeout(wait);
        const after = await at();
        expect(after.zoom, `${brand}, ${from} to ${to}`).toBeCloseTo(before.zoom, 5);
        expect(Math.abs(after.x - before.x), `${brand}, ${from} to ${to}`).toBeLessThan(1);
        expect(Math.abs(after.y - before.y), `${brand}, ${from} to ${to}`).toBeLessThan(1);
      }
    };
    const list = page.getByRole("navigation", { name: "Pages and frames" });
    // The first brand before anything was moved: the first fit must not come again.
    await change("Tern", "Light", "Both");
    await change("Tern", "Both", "Light");
    await list.getByRole("button", { name: "Wren", exact: true }).click();
    for (const [from, to] of [["Light", "Both"], ["Both", "Dark"], ["Dark", "Both"], ["Both", "Light"], ["Light", "Dark"], ["Dark", "Light"]] as const) await change("Wren", from, to);
  } finally {
    await places.close();
  }
});

test("a place that is taken out leaves the canvas and the list, and the others stay", async ({ page }) => {
  const places = await startPlaces(null);
  const folder = await mkdtemp(join(tmpdir(), "designplane-e2e-less-"));
  try {
    const download = join(folder, "pebble");
    await cp(pebble, download, { recursive: true });
    await page.goto(await places.openUrl());
    const canvas = page.getByRole("main", { name: "Canvas" });
    const list = page.getByRole("navigation", { name: "Pages and frames" });
    const windows = (place: string) => canvas.locator(`article[aria-label*=" · Pebble ${place} · "]`);
    await expect(windows("Post")).toHaveCount(2);
    await expect(windows("Notes")).toHaveCount(2);
    await expect(windows("Shelf")).toHaveCount(1);
    await expect(windows("Post").locator(".place-icon")).toHaveCount(2);
    await expect(list.getByRole("button", { name: "Pebble Post and Pebble Notes" })).toHaveCount(2);

    const file = join(download, "plugin.json");
    const plugin = JSON.parse(await readFile(file, "utf8")) as { places: { id: string }[] };
    for (const [gone, left] of [["post", { Post: 0, Notes: 2, Shelf: 1 }], ["shelf", { Post: 0, Notes: 2, Shelf: 0 }]] as const) {
      plugin.places = plugin.places.filter(({ id }) => id !== gone);
      await writeFile(file, JSON.stringify(plugin));
      await addPlugin(await checkPluginFolder(download), places.root);
      for (const [place, count] of Object.entries(left)) await expect(windows(place)).toHaveCount(count);
      await expect(list.getByRole("button", { name: /Pebble Post/ })).toHaveCount(0);
      await expect(list.getByRole("button", { name: /Pebble Notes/ })).toHaveCount(2);
      // One line for each brand, also with one place left.
      await expect(canvas.getByText("Made up for tests. Pebble does not exist.")).toHaveCount(2);
    }
  } finally {
    await places.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test("a message in a window has the size of a label at every zoom", async ({ page }) => {
  const places = await startPlaces(null);
  try {
    await page.route((url) => url.pathname.includes("/__designplane/place/"), (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
    await page.goto(await places.openUrl());
    const canvas = page.getByRole("main", { name: "Canvas" });
    const message = canvas.locator('article[aria-label*="Pebble Post"]').first().locator(".state, .banner");
    /** The height of a letter on the screen, in pixels. */
    const letters = () => message.evaluate((node) => parseFloat(getComputedStyle(node).fontSize) * (node.getBoundingClientRect().width / (node as HTMLElement).offsetWidth));
    await expect(message).toBeVisible();
    const first = await letters();
    expect(first).toBeGreaterThanOrEqual(11);
    const zoom = () => canvas.locator(".layer").evaluate((node) => new DOMMatrix(getComputedStyle(node).transform).a);
    await page.mouse.move(800, 500);
    await page.keyboard.down("Control");
    for (let step = 0; step < 60 && await zoom() > 0.24; step += 1) await page.mouse.wheel(0, 20);
    await page.keyboard.up("Control");
    expect(await zoom()).toBeLessThanOrEqual(0.24);
    await expect(message).toBeVisible();
    expect(await letters()).toBeCloseTo(first, 0);
  } finally {
    await places.close();
  }
});

test("the names of phones never meet and a finding is never cut, also at the smallest zoom", async ({ page }) => {
  const places = await startPlaces(null);
  const folder = await mkdtemp(join(tmpdir(), "designplane-e2e-phones-"));
  try {
    const download = join(folder, "pebble");
    await cp(pebble, download, { recursive: true });
    const file = join(download, "plugin.json");
    const plugin = JSON.parse(await readFile(file, "utf8")) as { places: { id: string; title: string; scene: string; whole: object; close: object; finding?: { text: string } }[] };
    const names: Record<string, string> = { post: "Pebblestones", notes: "Pebble home screen", shelf: "Pebbleboards" };
    for (const place of plugin.places) Object.assign(place, { title: names[place.id], scene: "shore", whole: { width: 390, height: 844 }, close: { width: 390, height: 560 } });
    plugin.places[0]!.finding!.text = "Pebblestones cuts 60 px off each side. Keep words between 185 and 1015 px.";
    await writeFile(file, JSON.stringify({ ...plugin, scenes: [{ id: "shore", title: "Shore" }] }));
    await addPlugin(await checkPluginFolder(download), places.root);
    await page.setViewportSize({ width: 820, height: 900 });
    await page.goto(await places.openUrl());
    const canvas = page.getByRole("main", { name: "Canvas" });
    await expect(canvas.locator("article.phone")).toHaveCount(5);
    const zoom = () => canvas.locator(".layer").evaluate((node) => new DOMMatrix(getComputedStyle(node).transform).a);
    const surface = (await canvas.boundingBox())!;
    await page.mouse.move(surface.x + surface.width / 2, surface.y + surface.height / 2);
    for (const wanted of [0.3, 0.18, 0.1]) {
      await page.keyboard.down("Control");
      for (let step = 0; step < 80 && await zoom() > wanted + 0.001; step += 1) await page.mouse.wheel(0, 10);
      await page.keyboard.up("Control");
      expect(await zoom()).toBeLessThanOrEqual(wanted + 0.001);
      const seen = await canvas.evaluate((main) => {
        const written = (element: Element) => { const range = document.createRange(); range.selectNodeContents(element); return range.getBoundingClientRect(); };
        const windows = [...main.querySelectorAll("article.phone")].slice(0, 3);
        const finding = windows[0]!.querySelector(".finding span")!;
        const board = [...main.querySelectorAll("h3")].find(({ textContent }) => textContent?.trim() === "Assets")!;
        return {
          names: windows.map((window) => { const { left, right, bottom } = written(window.querySelector(".place-title")!); return { left, right, bottom, page: window.querySelector(".page")!.getBoundingClientRect().top }; }),
          hidden: finding.scrollHeight - finding.clientHeight, shown: getComputedStyle(finding).overflow,
          finding: { right: written(finding).right, bottom: written(finding).bottom }, next: windows[1]!.getBoundingClientRect().left, below: board.getBoundingClientRect().top,
        };
      });
      for (const [index, name] of seen.names.entries()) {
        expect(name.bottom, `${wanted}: ${index}`).toBeLessThanOrEqual(name.page + 1);
        if (index > 0) expect(name.left - seen.names[index - 1]!.right, `${wanted}: ${index}`).toBeGreaterThan(3);
      }
      expect([seen.hidden <= 1, seen.shown]).toEqual([true, "visible"]);
      expect(seen.finding.right).toBeLessThan(seen.next);
      expect(seen.finding.bottom).toBeLessThanOrEqual(seen.below);
    }
  } finally {
    await places.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test("the plain address shows a long start command whole, and one click selects all of it", async ({ page }) => {
  const places = await startPlaces(null);
  try {
    const plain = `${/http:\/\/127\.0\.0\.1:\d+/.exec(await readFile(fileURLToPath(await places.openUrl()), "utf8"))![0]}/`;
    const command = `/Users/someone/${"a-long-folder/".repeat(8)}it\\'s\\ a\\ copy/start.sh`;
    await page.addInitScript((content) => document.addEventListener("readystatechange", () => {
      document.head.append(Object.assign(document.createElement("meta"), { name: "designplane-start-command", content }));
    }, { once: true }), command);
    await page.goto(plain);
    const box = page.locator("pre");
    await expect(box).toHaveText(command, { timeout: 5000 });
    await expect(page.getByText("The command opens the canvas in your default browser. To use this browser instead, copy the address the command prints and open it here. That address stays the same, so you can keep it as a bookmark.")).toBeVisible();
    expect(await box.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    await box.click();
    expect((await page.evaluate(() => getSelection()!.toString())).trim()).toBe(command);
  } finally {
    await places.close();
  }
});
