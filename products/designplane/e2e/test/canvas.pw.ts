import { readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { copyExample, type ExampleName, type ProjectCopy, type RunningServer } from "./support/project.js";

const WIDTHS = [390, 768, 1440] as const;
/** A cold dev server compiles a frame's page on its first request. */
const SLOW = { timeout: 60_000 };

interface FrameFacts {
  readonly name: string;
  /** Text the frame shows at every width. */
  readonly text: string;
}

interface ExampleFacts {
  readonly name: ExampleName;
  readonly extension: "svelte" | "tsx";
  /** The frames of the committed example; frame files of any other name are left out of the copy. */
  readonly frames: readonly FrameFacts[];
  readonly hero: { readonly file: string; readonly headline: string; readonly edited: string };
  readonly variants: {
    readonly frame: string;
    readonly file: string;
    readonly slot: string;
    readonly defaultVariant: { readonly name: string; readonly text: string };
    readonly otherVariant: { readonly name: string; readonly text: string };
  };
  /** Source of a frame the hot reload test adds. */
  readonly addedFrame: string;
}

const ADDED_FRAME = "notice";
const ADDED_TEXT = "Scheduled maintenance on Sunday";
const HEADLINE = "Ship from your terminal, not a dashboard.";
const EDITED_HEADLINE = "Deploy from your terminal, not a dashboard.";

const EXAMPLES: readonly ExampleFacts[] = [
  {
    name: "svelte",
    extension: "svelte",
    frames: [
      { name: "hero", text: HEADLINE },
      { name: "nav", text: "Start free" },
      { name: "pricing", text: "Pay for seats, not for deploys." },
    ],
    hero: { file: "landing/hero.frame.svelte", headline: HEADLINE, edited: EDITED_HEADLINE },
    variants: {
      frame: "pricing",
      file: "landing/pricing.frame.svelte",
      slot: "pricing",
      defaultVariant: { name: "cards", text: "Choose Team" },
      otherVariant: { name: "table", text: "Deploys" },
    },
    addedFrame: `<p class="bg-ink px-5 py-10 text-fg">${ADDED_TEXT}</p>\n`,
  },
  {
    name: "react",
    extension: "tsx",
    frames: [
      { name: "hero", text: HEADLINE },
      { name: "cta", text: "Free for one seat. No card needed." },
    ],
    hero: { file: "landing/hero.frame.tsx", headline: HEADLINE, edited: EDITED_HEADLINE },
    variants: {
      frame: "cta",
      file: "landing/cta.frame.tsx",
      slot: "cta",
      defaultVariant: { name: "banner", text: "Your next deploy is five commands away." },
      otherVariant: { name: "split", text: "Install Relay and deploy today." },
    },
    addedFrame: `export default function Notice() {\n  return <p className="bg-ink px-5 py-10 text-fg">${ADDED_TEXT}</p>;\n}\n`,
  },
];

const tileLabel = (frame: string, width: number, variant?: string) => [frame, width, variant].filter((part) => part !== undefined).join(" · ");

function tile(page: Page, frame: string, width: number, variant?: string): Locator {
  return page.locator(`article.tile[aria-label="${tileLabel(frame, width, variant)}"]`);
}

/** Every tile of a frame at a width, whatever its variant label. */
function tilesOf(page: Page, frame: string): Locator {
  return page.locator(`article.tile[aria-label^="${frame} · "]`);
}

const pageOf = (tileLocator: Locator) => tileLocator.frameLocator("iframe");

/**
 * Pans the canvas until the top of a tile is inside it. A tile outside the canvas has no page: it loads when it
 * comes into view.
 */
async function reveal(tileLocator: Locator): Promise<void> {
  const page = tileLocator.page();
  const surface = await page.getByRole("main", { name: "Canvas" }).boundingBox();
  const box = await tileLocator.boundingBox();
  if (!surface || !box) throw new Error("The canvas or the tile has no box");
  const margin = 80;
  const shown = Math.min(box.height, 240);
  const inside = box.y >= surface.y && box.y + shown <= surface.y + surface.height && box.x >= surface.x && box.x + Math.min(box.width, 240) <= surface.x + surface.width;
  if (inside) return;
  await page.mouse.move(surface.x + surface.width / 2, surface.y + surface.height / 2);
  await page.mouse.wheel(box.x - (surface.x + margin), box.y - (surface.y + margin));
  // While the canvas moves, and for a moment after, the pages take no pointer input.
  await expect(page.locator("main .layer")).not.toContainClass("still");
}

/** The tile's page answered the canvas: it is past "Loading", and shows neither "did not connect" nor an error. */
async function expectConnected(tileLocator: Locator, text: string): Promise<void> {
  // Tiles above this one grow as their pages report their heights, so it can move out of view again.
  await expect(async () => {
    await reveal(tileLocator);
    await expect(pageOf(tileLocator).getByText(text, { exact: false }).first()).toBeVisible({ timeout: 5000 });
  }).toPass(SLOW);
  await expect(tileLocator.locator(".state, .banner")).toHaveCount(0);
}

/** Camera movement is explicit, since canvas headers do not respond to DOM scrolling. */
async function pressOnCanvas(control: Locator): Promise<void> {
  const page = control.page();
  await expect(async () => {
    const canvas = await page.getByRole("main", { name: "Canvas" }).boundingBox();
    const box = await control.boundingBox();
    if (!canvas || !box) throw new Error("The canvas control has no box");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    if (x < canvas.x + 10 || x > canvas.x + canvas.width - 10 || y < canvas.y + 24 || y > canvas.y + canvas.height - 100) {
      await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + 80);
      await page.mouse.wheel(x - canvas.x - canvas.width / 2, y - canvas.y - 100);
      await expect(page.locator("main .layer")).not.toContainClass("still");
    }
    await control.click({ timeout: 2000 });
  }).toPass(SLOW);
}

const zoomReadout = (page: Page) => page.getByRole("button", { name: "Zoom", exact: true });

async function zoomPercent(page: Page): Promise<number> {
  const text = (await zoomReadout(page).innerText()).trim();
  const match = /^(\d+)%/.exec(text);
  if (!match) throw new Error(`The zoom readout shows "${text}"`);
  return Number(match[1]);
}

interface Overlap { readonly label: string; readonly tile: string; readonly by: number }

/** Each label row (group title, frame header, tile bar) that covers part of a tile's page, by more than a pixel. */
function labelOverlaps(page: Page): Promise<Overlap[]> {
  return page.evaluate(() => {
    const boxes = (selector: string) => [...document.querySelectorAll(selector)]
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ rect }) => rect.width > 0 && rect.height > 0);
    const labels = boxes(".group-inner, .frame-header .inner, .tile .bar-inner");
    const pages = boxes(".tile .page");
    const found: { label: string; tile: string; by: number }[] = [];
    for (const label of labels) {
      for (const tilePage of pages) {
        const vertical = Math.min(label.rect.bottom, tilePage.rect.bottom) - Math.max(label.rect.top, tilePage.rect.top);
        const horizontal = Math.min(label.rect.right, tilePage.rect.right) - Math.max(label.rect.left, tilePage.rect.left);
        if (vertical > 1 && horizontal > 1) {
          found.push({
            label: `${label.element.className}: ${(label.element.textContent ?? "").trim().slice(0, 40)}`,
            tile: tilePage.element.closest("article")?.getAttribute("aria-label") ?? "",
            by: Math.round(Math.min(vertical, horizontal)),
          });
        }
      }
    }
    return found;
  });
}

declare global {
  interface Window {
    asPage(path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<Response>;
  }
}

/** One-based line of the first line of a file that contains `text`. */
async function lineOf(file: string, text: string): Promise<number> {
  const index = (await readFile(file, "utf8")).split("\n").findIndex((line) => line.includes(text));
  if (index < 0) throw new Error(`${file} has no line with ${text}`);
  return index + 1;
}

for (const example of EXAMPLES) {
  test.describe(`${example.name} example`, () => {
    let project: ProjectCopy;
    let server: RunningServer;

    const frameFile = (path: string) => join(project.framesDirectory, path);

    async function openCanvas(page: Page): Promise<void> {
      // For the tests' own calls to the daemon: they send the key the page was given.
      await page.addInitScript(() => {
        window.asPage = (path, init = {}) => fetch(path, { ...init, headers: { ...init.headers, authorization: `Bearer ${sessionStorage.getItem("devroll:page-key")}` } });
      });
      await page.goto(server.openUrl);
      await expect(tile(page, "hero", 1440)).toBeVisible(SLOW);
    }

    test.beforeAll(async () => {
      test.setTimeout(120_000);
      project = await copyExample(example.name, example.frames.map(({ name }) => name));
      server = await project.start();
    });

    test.afterAll(async () => {
      await project?.remove();
    });

    test("the canvas shows every frame at 390, 768 and 1440 without errors", async ({ page }) => {
      test.setTimeout(240_000);
      const problems: string[] = [];
      page.on("console", (message) => {
        if (message.type() === "error") problems.push(`console: ${message.text()}`);
      });
      page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));

      await openCanvas(page);

      for (const frame of example.frames) {
        const variant = frame.name === example.variants.frame ? example.variants.defaultVariant.name : undefined;
        for (const width of WIDTHS) {
          // The variant label joins the tile's name once the frame's page has reported its slots.
          const frameTile = tile(page, frame.name, width, variant);
          await expect(frameTile).toBeVisible(SLOW);
          await expectConnected(frameTile, frame.text);
          expect(await pageOf(frameTile).locator("html").evaluate(() => location.origin)).toBe(server.devOrigin);
          expect(await pageOf(frameTile).locator("html").evaluate(() => window.innerWidth)).toBe(width);
          // The frames are drawn with the project's styles, at each tile's own width.
          if (frame.name === "hero" && width !== 768) await expect(pageOf(frameTile).locator("h1")).toHaveCSS("font-size", width === 390 ? "36px" : "60px");
        }
      }
      expect(problems).toEqual([]);
    });

    test("a frame switches variants in one row and compares them side by side", async ({ page }) => {
      const { frame, slot, defaultVariant, otherVariant } = example.variants;
      await openCanvas(page);

      // The label names the variant only once the tile's page has loaded, and that waits until the tile is near the view.
      await expectConnected(page.locator(`article.tile[aria-label^="${tileLabel(frame, 1440)}"]`), defaultVariant.text);
      const first = tile(page, frame, 1440, defaultVariant.name);
      await expectConnected(first, defaultVariant.text);
      await expect(pageOf(first).getByText(otherVariant.text, { exact: true })).toHaveCount(0);
      const switches = page.getByRole("group", { name: `Variant of ${slot}` });
      await pressOnCanvas(switches.getByRole("button", { name: otherVariant.name, exact: true }));
      const second = tile(page, frame, 1440, otherVariant.name);
      await expectConnected(second, otherVariant.text);
      await expect(pageOf(second).getByText(defaultVariant.text, { exact: true })).toHaveCount(0);
      await expect(first).toHaveCount(0);
      await expect(tilesOf(page, frame)).toHaveCount(WIDTHS.length);

      await pressOnCanvas(page.getByRole("button", { name: "Compare the 2 variants side by side" }));
      const stage = page.getByRole("region", { name: `Compare the variants of ${frame}` });
      const firstPreview = stage.locator(`iframe[title="${defaultVariant.name} at 1440"]`);
      const secondPreview = stage.locator(`iframe[title="${otherVariant.name} at 1440"]`);
      await expect(firstPreview.contentFrame().getByText(defaultVariant.text, { exact: true })).toBeVisible(SLOW);
      await expect(secondPreview.contentFrame().getByText(otherVariant.text, { exact: true })).toBeVisible(SLOW);
      await expect(firstPreview.contentFrame().getByText(otherVariant.text, { exact: true })).toHaveCount(0);
      await expect(secondPreview.contentFrame().getByText(defaultVariant.text, { exact: true })).toHaveCount(0);
      const firstBox = await firstPreview.boundingBox();
      const secondBox = await secondPreview.boundingBox();
      if (!firstBox || !secondBox) throw new Error("A variant tile has no box");
      expect(secondBox.x).toBeGreaterThanOrEqual(firstBox.x + firstBox.width);

      await stage.getByRole("button", { name: "390", exact: true }).click();
      await expect(stage.locator(`iframe[title="${otherVariant.name} at 390"]`).contentFrame().locator("html")).toBeVisible(SLOW);
      await stage.getByRole("button", { name: `Pick ${otherVariant.name} as winner` }).click();
      const choice = page.getByRole("dialog", { name: "Choose the winner" });
      await expect(choice).toContainText(otherVariant.name);
      await choice.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.keyboard.press("Escape");
      await expect(stage).toHaveCount(0);
      await expect(switches.getByRole("button", { name: otherVariant.name, exact: true })).toHaveAttribute("aria-pressed", "true");
    });

    test("zooming with Ctrl and the wheel, Shift+0 and Shift+1, with labels clear of the tiles", async ({ page }) => {
      await openCanvas(page);
      // Every frame has reported its height and variants, so the layout no longer moves on its own.
      for (const frame of example.frames) {
        const variant = frame.name === example.variants.frame ? example.variants.defaultVariant.name : undefined;
        await expectConnected(tile(page, frame.name, 1440, variant), frame.text);
      }
      const { frame, slot, defaultVariant, otherVariant } = example.variants;
      const switches = page.getByRole("group", { name: `Variant of ${slot}` });
      await pressOnCanvas(switches.getByRole("button", { name: otherVariant.name, exact: true }));
      await expectConnected(tile(page, frame, 1440, otherVariant.name), otherVariant.text);
      await pressOnCanvas(switches.getByRole("button", { name: defaultVariant.name, exact: true }));

      const fitted = await zoomPercent(page);
      expect(fitted).toBeLessThan(100);
      expect(await labelOverlaps(page)).toEqual([]);

      const surface = await page.getByRole("main", { name: "Canvas" }).boundingBox();
      if (!surface) throw new Error("The canvas has no box");
      await page.mouse.move(surface.x + surface.width / 2, surface.y + surface.height / 2);
      await page.keyboard.down("Control");
      await page.mouse.wheel(0, 120);
      await page.keyboard.up("Control");
      await expect.poll(() => zoomPercent(page)).toBeLessThan(fitted);
      expect(await labelOverlaps(page)).toEqual([]);

      // One wheel event zooms by a bounded step, so two of them pass the zoom the canvas started at.
      await page.keyboard.down("Control");
      await page.mouse.wheel(0, -120);
      await expect.poll(() => zoomPercent(page)).toBe(fitted);
      await page.mouse.wheel(0, -120);
      await page.keyboard.up("Control");
      await expect.poll(() => zoomPercent(page)).toBeGreaterThan(fitted);

      await page.keyboard.press("Shift+0");
      await expect(zoomReadout(page)).toContainText("100%");
      expect(await labelOverlaps(page)).toEqual([]);

      await page.keyboard.press("Shift+1");
      await expect.poll(() => zoomPercent(page)).toBeLessThan(100);
      // Fitting shows the tiles from the top: the first row is inside the canvas again.
      await expect.poll(async () => {
        const top = await page.evaluate(() => Math.min(...[...document.querySelectorAll("article.tile")].map((element) => element.getBoundingClientRect().top)));
        return top >= surface.y && top < surface.y + surface.height / 2;
      }).toBe(true);
      expect(await labelOverlaps(page)).toEqual([]);
    });

    test("the first press works in the page, Escape leaves it, and scrolling or Space over a page moves the canvas", async ({ page }) => {
      await openCanvas(page);
      const heroTile = tile(page, "hero", 1440);
      await expectConnected(heroTile, example.hero.headline);
      await reveal(heroTile);
      const headline = pageOf(heroTile).locator("h1");
      await headline.evaluate(() => {
        const counter = window as unknown as { clicksSeen: number };
        counter.clicksSeen = 0;
        document.addEventListener("click", () => { counter.clicksSeen += 1; });
      });
      await headline.click();
      expect(await headline.evaluate(() => (window as unknown as { clicksSeen: number }).clicksSeen)).toBe(1);
      await expect(heroTile).toContainClass("active");
      expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("IFRAME");
      await expect(heroTile.locator(".shield")).toHaveCount(0);

      const top = async () => (await heroTile.boundingBox())!.y;
      const box = (await headline.boundingBox())!;
      const from = { x: box.x + 20, y: box.y + 10 };
      await page.mouse.move(from.x, from.y);
      const before = await top();
      await page.mouse.wheel(0, 60);
      await expect.poll(top).toBeCloseTo(before - 60, 0);
      await expect(page.locator("main .layer")).not.toContainClass("still");

      // The page has the keyboard, so it reports Space; the drag that starts over it pans.
      await page.keyboard.down("Space");
      await expect(page.locator("main .layer")).toContainClass("still");
      await page.mouse.down();
      await page.mouse.move(from.x, from.y + 60, { steps: 4 });
      await page.mouse.up();
      await page.keyboard.up("Space");
      await expect.poll(top).toBeCloseTo(before, 0);
      await expect(page.locator("main .layer")).not.toContainClass("still");

      await headline.click();
      await page.keyboard.press("Escape");
      await expect(heroTile).not.toContainClass("active");
      await expect(heroTile).toContainClass("selected");
      await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Canvas");
    });

    test("Select attaches the element to the panel without opening a Comment box", async ({ page }) => {
      const sourceLine = await lineOf(frameFile(example.hero.file), "<h1");
      const location = new RegExp(`src/design/${example.hero.file.replaceAll(".", "\\.")}:${sourceLine}$`);
      await openCanvas(page);
      const heroTile = tile(page, "hero", 1440);
      await expectConnected(heroTile, example.hero.headline);
      await page.keyboard.press("s");
      await expect(page.getByText("Click an element to add it to your message")).toBeVisible();
      await expect(pageOf(heroTile).locator("html")).toHaveCSS("cursor", "crosshair");
      await pageOf(heroTile).locator("h1").click();

      const chat = page.locator("devroll-chat");
      await expect(chat.locator('[data-role="pending-label"]')).toHaveText(location);
      await expect(chat.locator("textarea")).toBeFocused();
      await expect(page.getByRole("region", { name: "Comment on this element" })).toHaveCount(0);
    });

    test("a comment on an element becomes a thread with the source line, a pin and a selection", async ({ page }) => {
      const sourceLine = await lineOf(frameFile(example.hero.file), "<h1");
      const location = new RegExp(`src/design/${example.hero.file.replaceAll(".", "\\.")}:${sourceLine}$`);
      const text = `Shorten this headline (${Date.now()})`;

      await openCanvas(page);
      const heroTile = tile(page, "hero", 1440);
      await expectConnected(heroTile, example.hero.headline);

      await page.keyboard.press("n");
      const chat = page.locator("devroll-chat");
      const outside = chat.locator('[data-role="recipient-outside"]');
      await expect(outside).toBeEnabled();
      await outside.click();
      await expect(outside).toHaveAttribute("aria-pressed", "true");

      await page.keyboard.press("c");
      await expect(page.getByText("Click an element in any tile to comment on it")).toBeVisible();
      // The page shows the crosshair once it knows that the next click picks an element.
      await expect(pageOf(heroTile).locator("html")).toHaveCSS("cursor", "crosshair");
      await pageOf(heroTile).locator("h1").click();

      const comment = page.getByRole("region", { name: "Comment on this element" });
      await expect(comment.getByRole("textbox", { name: "Comment" })).toBeFocused();
      await expect(comment).toContainText("Outside agent");
      await expect(page.getByText("Click an element in any tile to comment on it")).toHaveCount(0);

      await expect.poll(async () => {
        const selection = await page.evaluate(async () => (await (await window.asPage("/selection")).json() as { selection: unknown }).selection);
        return selection as { frameId: string; viewportWidth: number; target: { textExcerpt: string; sourceLocation: { path: string; line: number } | null } } | null;
      }).toMatchObject({
        frameId: "landing/hero",
        viewportWidth: 1440,
        target: { textExcerpt: expect.stringContaining("Ship from your terminal"), sourceLocation: { path: expect.stringMatching(location.source.replace(/:\d+\$$/, "$")), line: sourceLine } },
      });

      await comment.getByRole("textbox", { name: "Comment" }).fill(text);
      await comment.getByRole("button", { name: "Send", exact: true }).click();
      await expect(comment).toHaveCount(0);
      const sent = chat.locator("article.message", { hasText: text });
      await expect(sent).toBeVisible();
      await expect(sent.locator('[data-role="context"]')).toHaveText(location);
      // Sending to the outside agent starts no built-in turn.
      expect(await page.evaluate(async () => (await (await window.asPage("/iteration/turns")).json() as { turns: unknown[] }).turns)).toEqual([]);

      await page.getByRole("tab", { name: "Threads" }).click();
      const row = page.locator("devroll-thread-list li", { hasText: text });
      await expect(row).toHaveCount(1);
      await expect(row.locator('[data-role="anchor"]')).toHaveText(location);
      const threadId = await row.getAttribute("data-thread-id");
      expect(threadId).toBeTruthy();

      const pin = heroTile.locator(".pin").last();
      await expect(pin).toBeVisible();
      await pin.click();
      await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
      await expect(chat.locator("article.message", { hasText: text })).toBeVisible();
      await expect(pin).toContainClass("highlighted");

      // Removing the thread removes its pin, and leaves the project as the next test expects it.
      const pins = await heroTile.locator(".pin").count();
      expect(await page.evaluate(async (id) => (await window.asPage(`/iteration/threads/${id}`, { method: "DELETE" })).ok, threadId)).toBe(true);
      await expect(heroTile.locator(".pin")).toHaveCount(pins - 1);
    });

    test("editing, adding and deleting frame files updates the tiles", async ({ page }) => {
      test.setTimeout(180_000);
      await openCanvas(page);
      const heroTile = tile(page, "hero", 768);
      await expectConnected(heroTile, example.hero.headline);

      const heroFile = frameFile(example.hero.file);
      const original = await readFile(heroFile, "utf8");
      const added = frameFile(`landing/${ADDED_FRAME}.frame.${example.extension}`);
      try {
        await writeFile(heroFile, original.replace(example.hero.headline, example.hero.edited));
        await expect(pageOf(heroTile).locator("h1")).toHaveText(example.hero.edited, SLOW);
        await writeFile(heroFile, original);
        await expect(pageOf(heroTile).locator("h1")).toHaveText(example.hero.headline, SLOW);

        await expect(tilesOf(page, ADDED_FRAME)).toHaveCount(0);
        await writeFile(added, example.addedFrame);
        await expect(tilesOf(page, ADDED_FRAME)).toHaveCount(WIDTHS.length, SLOW);
        for (const width of WIDTHS) await expectConnected(tile(page, ADDED_FRAME, width), ADDED_TEXT);

        await rm(added);
        await expect(tilesOf(page, ADDED_FRAME)).toHaveCount(0, SLOW);
        await expect(tilesOf(page, "hero")).toHaveCount(WIDTHS.length);
      } finally {
        await writeFile(heroFile, original);
        await rm(added, { force: true });
      }
    });

    test("the Agents dialog lists the default homes", async ({ page }) => {
      await openCanvas(page);
      await page.getByRole("button", { name: "Agents", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Agents" });
      await expect(dialog).toBeVisible();
      const homes = dialog.locator("devroll-agent-homes");
      // Each home is asked for its version and sign-in before the list is drawn.
      await expect(homes.locator("li .name")).toHaveText(["Claude Code default", "Codex default"], SLOW);
      await expect(homes.locator("li .directory")).toHaveText(["CLI default", "CLI default"]);
      await expect(homes.locator('[data-role="error"]')).toBeHidden();
    });

    test("the canvas problems list reports the slot that still has several variants", async ({ page }) => {
      await openCanvas(page);
      await page.getByRole("button", { name: /^\d+ to fix$/ }).click();
      const list = page.getByRole("region", { name: "What the check found" });
      const rows = list.locator("[data-problem-code=open_variants]");
      await expect(list).toBeVisible(SLOW);
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText(example.variants.slot);
      await expect(rows).toContainText(`src/design/${example.variants.file}`);
    });

    test("a screen remembers Design, Live and Side by side across reloads", async ({ page }) => {
      await openCanvas(page);
      const path = page.getByRole("button", { name: "Set the path of the Landing screen" });
      const pathField = page.getByRole("textbox", { name: "Path of the Landing screen in the app" });
      await expect(async () => {
        const box = (await path.boundingBox())!;
        const surface = (await page.getByRole("main", { name: "Canvas" }).boundingBox())!;
        if (box.y < surface.y || box.y > surface.y + surface.height - 50) {
          await page.mouse.move(surface.x + surface.width / 2, surface.y + surface.height / 2);
          await page.mouse.wheel(0, box.y - surface.y - 80);
        }
        await path.click({ timeout: 2000 });
      }).toPass(SLOW);
      await pathField.fill("/");
      await pathField.press("Enter");

      const modes = page.getByRole("group", { name: "What to show of this page" });
      const button = (name: string) => modes.getByRole("button", { name, exact: true });
      const tiles = (source: string) => page.locator(`article.tile:has([data-tile^="${source}@"])`);
      await expect(button("Design")).toHaveAttribute("aria-pressed", "true");
      await button("Side by side").click();
      await expect(tiles("screen:landing")).toHaveCount(3);
      await expect(tiles("live:landing")).toHaveCount(3);
      await button("Live").click();
      await expect(tiles("screen:landing")).toHaveCount(0);
      await expect(tiles("live:landing")).toHaveCount(3);

      await page.reload();
      await expect(button("Live")).toHaveAttribute("aria-pressed", "true");
      await expect(tiles("live:landing")).toHaveCount(3);
      await button("Design").click();
      await expect(tiles("screen:landing")).toHaveCount(3);
      await expect(tiles("live:landing")).toHaveCount(0);

      await page.getByRole("button", { name: "Path of the Landing screen: /. Edit" }).click();
      await pathField.fill("");
      await pathField.press("Enter");
      await expect(modes).toHaveCount(0);
    });

    test("full width keeps a sticky header and restores scroll when going back from a router link", async ({ page }) => {
      await page.addInitScript(() => {
        if (location.pathname !== "/settings" || new URLSearchParams(location.search).get("panel") !== "focus") return;
        document.addEventListener("DOMContentLoaded", () => {
          const header = document.createElement("div");
          header.style.cssText = "position:sticky;top:0;z-index:1000;background:white;color:black;padding:8px";
          const routerLink = document.createElement("a");
          routerLink.href = "/plan?from=router";
          routerLink.textContent = "Go through the app router";
          routerLink.addEventListener("click", (event) => {
            event.preventDefault();
            history.pushState({}, "", routerLink.href);
          });
          header.append(routerLink);
          document.body.prepend(header);
          const spacer = document.createElement("div");
          spacer.style.height = "2000px";
          document.body.append(spacer);
        }, { once: true });
      });

      await openCanvas(page);
      const hero = tile(page, "hero", 1440);
      await expectConnected(hero, example.hero.headline);
      await pageOf(hero).locator("h1").click();
      await page.keyboard.press("f");
      const bar = page.getByRole("group", { name: "Full width", exact: true });
      const focused = () => pageOf(page.locator("article.tile.full"));
      await expect(bar).toBeVisible();
      await expect(focused().locator("h1")).toHaveText(example.hero.headline, SLOW);
      await focused().locator("h1").evaluate((headline) => {
        const link = document.createElement("a");
        link.href = "/settings?panel=focus";
        link.textContent = "Open live settings";
        headline.after(link);
      });
      await focused().getByRole("link", { name: "Open live settings" }).click();
      await expect(bar).toContainText("/settings?panel=focus");
      const router = focused().getByRole("link", { name: "Go through the app router" });
      await expect(router).toBeVisible(SLOW);
      const scrollY = () => router.evaluate(() => window.scrollY);
      const before = (await router.boundingBox())!.y;
      await router.evaluate(() => window.scrollTo(0, 420));
      await expect.poll(scrollY).toBe(420);
      expect((await router.boundingBox())!.y).toBeCloseTo(before, 0);
      await router.click();
      await expect(bar).toContainText("/plan?from=router");
      await bar.getByRole("button", { name: "Back to /settings?panel=focus" }).click();
      await expect.poll(scrollY, SLOW).toBe(420);
      await bar.getByRole("button", { name: "Forward to /plan?from=router" }).click();
      await expect(bar).toContainText("/plan?from=router");

      await page.getByRole("button", { name: "Full view", exact: true }).click();
      await expect(page.getByRole("complementary", { name: "Threads and chat" })).toHaveCount(0);
      await page.getByRole("button", { name: "Toggle chat sheet" }).click();
      await expect(page.getByRole("complementary", { name: "Threads and chat" })).toBeVisible();
      await page.getByRole("button", { name: "Exit full view", exact: true }).click();
      await bar.getByRole("button", { name: "Canvas", exact: false }).click();
      await expect(bar).toHaveCount(0);
      await expect(hero).toBeVisible();
    });

    test("the outline finds and reorders frames, restores a hidden frame and adds a live page", async ({ page }) => {
      await openCanvas(page);
      const outline = page.getByRole("navigation", { name: "Pages and frames" });
      const search = outline.getByRole("searchbox");
      const rows = outline.getByRole("group");
      const frame = (name: string) => outline.getByRole("group", { name, exact: true });
      const order = await rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")!));
      const first = order[0]!;
      const last = order.at(-1)!;

      await search.fill(last);
      await expect(rows).toHaveCount(1);
      await expect(frame(last)).toBeVisible();
      await search.clear();
      await expect(rows).toHaveCount(order.length);
      const rowHeight = (await frame(last).boundingBox())!.height;
      await frame(first).dragTo(frame(last), { targetPosition: { x: 20, y: rowHeight - 3 } });
      await expect(rows.last()).toHaveAttribute("aria-label", first);
      await page.reload();
      await expect(rows.last()).toHaveAttribute("aria-label", first);

      await frame(first).hover();
      await frame(first).getByRole("button", { name: `Move ${first} up` }).click();
      await expect(rows.nth(order.length - 2)).toHaveAttribute("aria-label", first);

      await frame(first).getByRole("button", { name: first, exact: true }).click();
      await page.getByRole("button", { name: `More for ${first}`, exact: true }).click();
      await page.getByRole("menuitem", { name: "Hide this frame" }).click();
      await expect(frame(first)).toHaveCount(0);
      await outline.getByRole("button", { name: `Show landing/${first}`, exact: true }).click();
      await expect(frame(first)).toBeVisible();

      await outline.getByRole("button", { name: "Show a live page" }).click();
      const dialog = page.getByRole("dialog", { name: "Show a live page" });
      await dialog.getByRole("textbox", { name: "Path", exact: true }).fill("/plan");
      await dialog.getByRole("button", { name: "Show page" }).click();
      await expect(outline.getByRole("button", { name: "/plan Live only", exact: true })).toBeVisible();
    });

    test("an open tab says how to open the canvas again when the dev server and its daemon restart", async ({ page }) => {
      test.setTimeout(240_000);
      await openCanvas(page);
      const heroTile = tile(page, "hero", 1440);
      await expectConnected(heroTile, example.hero.headline);
      const before = server;
      const key = await page.evaluate(() => sessionStorage.getItem("devroll:page-key"));

      await server.stop();
      await expect(page.getByText("Daemon not answering, retrying")).toBeVisible(SLOW);

      // Another program takes the address of the stopped daemon: the tab asks it for proof and gives it nothing else.
      const heard: string[] = [];
      const stranger = createServer((request, response) => {
        heard.push(`${request.method} ${request.url} ${JSON.stringify(request.headers)}`);
        response.setHeader("content-type", "application/json").end('{"proof":"AAAA"}');
      });
      stranger.on("upgrade", (request, socket) => { heard.push(`UPGRADE ${request.url}`); socket.destroy(); });
      await new Promise<void>((done) => stranger.listen(Number(new URL(before.canvasOrigin).port), "127.0.0.1", done));
      try {
        await expect(page.getByText("This window is old")).toBeVisible(SLOW);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.keyboard.press("n");
        await page.waitForTimeout(500);
      } finally {
        stranger.closeAllConnections();
        await new Promise((done) => stranger.close(done));
      }
      expect(heard.length).toBeGreaterThan(0);
      expect(heard.filter((line) => !line.startsWith("GET /proof/"))).toEqual([]);
      expect(heard.join(" ")).not.toContain(key);

      server = await project.start();
      expect(server.canvasOrigin).not.toBe(before.canvasOrigin);
      expect(server.devOrigin).toBe(before.devOrigin);
      // The daemon has a new key and address: the open tab keeps what is in it, and the printed address opens it again.
      await expect(page.getByText("This window is old")).toBeVisible();
      await openCanvas(page);
      await expectConnected(heroTile, example.hero.headline);
    });

    test("the theme, the panel width and the page views are there again after a restart", async ({ page }) => {
      test.setTimeout(240_000);
      await openCanvas(page);
      const scheme = page.getByRole("button", { name: "Colour scheme" });
      const panel = page.getByRole("separator", { name: "Resize the panel" });
      const width = Number(await panel.getAttribute("aria-valuenow"));
      await scheme.click();
      await page.getByRole("menuitem", { name: "Dark" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await panel.focus();
      await page.keyboard.press("ArrowLeft");
      await expect(panel).not.toHaveAttribute("aria-valuenow", String(width));
      const resized = (await panel.getAttribute("aria-valuenow"))!;
      await page.evaluate(() => window.asPage("/view", { method: "POST", headers: { "content-type": "application/json" }, body: '{"pageViews":{"landing":"both"}}' }));
      // The saves of the theme and the width may still be on their way.
      const saved = () => page.evaluate(async () => (await window.asPage("/view")).json());
      await expect.poll(saved, SLOW).toEqual({ view: { appearance: "dark", panelWidth: Number(resized), pageViews: { landing: "both" } } });

      const before = server.canvasOrigin;
      await server.stop();
      server = await project.start();
      expect(server.canvasOrigin).not.toBe(before);
      await openCanvas(page);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await expect(panel).toHaveAttribute("aria-valuenow", resized);
      expect(await page.evaluate(async () => (await window.asPage("/view")).json())).toEqual({ view: { appearance: "dark", panelWidth: Number(resized), pageViews: { landing: "both" } } });
      await rm(join(project.root, ".designplane", "view.json"));
    });

    test("choices that wait behind an unfinished save are there after a reload, and never in the browser's storage", async ({ page }) => {
      await openCanvas(page);
      const scheme = page.getByRole("button", { name: "Colour scheme" });
      const panel = page.getByRole("separator", { name: "Resize the panel" });
      const width = (await panel.getAttribute("aria-valuenow"))!;
      // The first save never gets through, so what follows waits behind it.
      const held: string[] = [];
      await page.route("**/view", (route) => { held.push(route.request().postData()!); }, { times: 1 });
      await scheme.click();
      await page.getByRole("menuitem", { name: "Dark" }).click();
      await expect.poll(() => held).toEqual(['{"appearance":"dark"}']);
      await panel.focus();
      await page.keyboard.press("ArrowLeft");
      await expect(panel).not.toHaveAttribute("aria-valuenow", width);
      const resized = (await panel.getAttribute("aria-valuenow"))!;
      expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual(["devroll:page-key"]);
      expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(resized);

      await page.reload();
      await expect(panel).toHaveAttribute("aria-valuenow", resized, SLOW);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      expect(await page.evaluate(async () => (await window.asPage("/view")).json())).toEqual({ view: { appearance: "dark", panelWidth: Number(resized) } });
      await rm(join(project.root, ".designplane", "view.json"));
    });

    test("only the printed address opens the canvas, and the key stays out of the address and the history", async ({ page, context }) => {
      const visited: string[] = [];
      page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) visited.push(frame.url()); });
      await openCanvas(page);
      const key = await page.evaluate(() => sessionStorage.getItem("devroll:page-key"));
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      expect(page.url()).toBe(`${server.canvasOrigin}/`);
      expect(visited.join(" ")).not.toContain(key);
      expect(await context.cookies()).toEqual([]);
      await page.reload();
      await expect(tile(page, "hero", 1440)).toBeVisible(SLOW);

      const other = await context.newPage();
      // The bare address, an old bookmark, and an address a browser kept from an earlier opening.
      const used = visited.find((url) => url.includes("#open="));
      expect(used).toBeDefined();
      for (const url of [`${server.canvasOrigin}/`, used!]) {
        await other.goto("about:blank");
        await other.goto(url);
        await expect(other.getByRole("heading", { name: "Open it with designplane dev" })).toBeVisible();
        expect(other.url()).toBe(`${server.canvasOrigin}/`);
        await expect(other.locator("iframe")).toHaveCount(0);
      }
      await other.close();
    });

    test("the canvas lists the projects as soon as it opens", async ({ page }) => {
      const listed = page.waitForResponse((response) => new URL(response.url()).pathname === "/projects", SLOW);
      await openCanvas(page);
      expect((await listed).status()).toBe(200);
    });

    test("page controls stay reachable at 820 pixels with the outline and chat open", async ({ page }) => {
      await page.setViewportSize({ width: 820, height: 900 });
      await openCanvas(page);
      const outline = page.getByRole("navigation", { name: "Pages and frames" });
      const chat = page.getByRole("complementary", { name: "Threads and chat" });
      await page.keyboard.press("n");
      await expect(chat.locator("devroll-chat")).toBeVisible();

      const landing = outline.getByRole("button", { name: "Landing No path", exact: true });
      await landing.click();
      await page.getByRole("button", { name: "Set the path of the Landing screen" }).click();
      const path = page.getByRole("textbox", { name: "Path of the Landing screen in the app" });
      await path.fill("/");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      const view = page.getByRole("group", { name: "What to show of this page" });
      const both = view.getByRole("button", { name: "Side by side" });
      await both.click();
      await expect(both).toHaveAttribute("aria-pressed", "true");
      await view.getByRole("button", { name: "Live", exact: true }).click();
      const design = view.getByRole("button", { name: "Design", exact: true });
      await design.click();
      await expect(design).toHaveAttribute("aria-pressed", "true");
      await expect(chat).toBeVisible();

      await page.getByRole("button", { name: "Path of the Landing screen: /. Edit" }).click();
      await path.fill("");
      await path.press("Enter");
      await expect(view).toHaveCount(0);
    });

    test("a link in a design can lead to a saved live-only page", async ({ page }) => {
      await openCanvas(page);
      const outline = page.getByRole("navigation", { name: "Pages and frames" });
      await outline.getByRole("button", { name: "Show a live page" }).click();
      const dialog = page.getByRole("dialog", { name: "Show a live page" });
      await dialog.getByRole("textbox", { name: "Path", exact: true }).fill("/changelog");
      await dialog.getByRole("button", { name: "Show page" }).click();

      const hero = tile(page, "hero", 1440);
      await expectConnected(hero, example.hero.headline);
      await pageOf(hero).locator("h1").evaluate((heading) => {
        const link = document.createElement("a");
        link.href = "/changelog";
        link.textContent = "Read the changelog";
        heading.after(link);
      });
      await pageOf(hero).getByRole("link", { name: "Read the changelog" }).click();
      const route = page.locator('article.tile:has([data-tile="route-changelog@1440"])');
      await expect(route).toContainClass("selected");
      await expect.poll(() => pageOf(route).locator("html").evaluate(() => location.pathname)).toBe("/changelog");
      await expect(page.getByRole("group", { name: "Full width", exact: true })).toHaveCount(0);
    });

    test("earlier threads follow the page and frame, and a draft sends only from its own frame", async ({ page }) => {
      await openCanvas(page);
      const other = example.variants.frame;
      const titles = ["Earlier note about the hero", `Earlier note about ${other}`] as const;
      const draft = "Send this from the hero";
      const otherDraft = `Keep writing about ${other}`;
      const seeded = await page.evaluate(async (notes) => Promise.all(notes.map(async ({ frame, title }) => {
        const response = await window.asPage("/iteration/threads", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "chat", title, anchor: { pageUrl: null, target: null, activeVariants: {}, viewportWidth: 1440,
            surface: { frameId: `landing/${frame}`, tileId: `landing/${frame}@1440` } } }),
        });
        if (!response.ok) throw new Error(`Could not seed a thread (${response.status})`);
        return ((await response.json()) as { thread: { id: string } }).thread.id;
      })), [{ frame: "hero", title: titles[0] }, { frame: other, title: titles[1] }]);
      try {
        const outline = page.getByRole("navigation", { name: "Pages and frames" });
        const frame = (name: string) => outline.getByRole("group", { name, exact: true }).getByRole("button", { name: new RegExp(`^${name}\\b`) });
        const earlier = page.getByRole("region", { name: "Earlier threads" });
        const chat = page.locator("devroll-chat");
        const field = chat.getByRole("textbox");
        await outline.getByRole("button", { name: /^Landing/ }).click();
        for (const title of titles) await expect(earlier.getByRole("button", { name: new RegExp(title) })).toBeVisible();

        await frame("hero").click();
        await expect(earlier).toContainText(titles[0]);
        await expect(earlier).not.toContainText(titles[1]);
        await field.fill(draft);
        await frame(other).click();
        await expect(earlier).toContainText(titles[1]);
        await expect(earlier).not.toContainText(titles[0]);
        await expect(field).toHaveValue("");
        await expect(chat.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
        await field.fill(otherDraft);
        await page.getByRole("tab", { name: "Threads" }).click();
        await page.getByRole("tab", { name: "Chat" }).click();
        await expect(field).toHaveValue(otherDraft);
        await frame("hero").click();
        await expect(field).toHaveValue(draft);
        await chat.locator('[data-role="recipient-outside"]').click();
        await chat.getByRole("button", { name: "Send", exact: true }).click();
        await expect(chat.locator("article.message").filter({ hasText: draft })).toBeVisible();
        const sent = await page.evaluate(async (text) => {
          const { threads } = await (await window.asPage("/iteration/threads")).json() as { threads: Array<{
            id: string; anchor?: { surface?: { frameId?: string } }; messages: Array<{ text: string }>;
          }> };
          return threads.find(({ messages }) => messages.some((message) => message.text === text));
        }, draft);
        if (sent) seeded.push(sent.id);
        expect(sent?.anchor?.surface?.frameId).toBe("landing/hero");
        await frame(other).click();
        await expect(field).toHaveValue(otherDraft);
        await frame("hero").click();
        await expect(field).toHaveValue("");
      } finally {
        await page.evaluate(async (ids) => Promise.all(ids.map((id) => window.asPage(`/iteration/threads/${id}`, { method: "DELETE" }))), seeded);
      }
    });

    test("Chat without an open thread shows the composer while Threads shows the project list", async ({ page }) => {
      await openCanvas(page);
      const id = await page.evaluate(async () => {
        const response = await window.asPage("/iteration/threads", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "chat", title: "A different frame's thread", anchor: { pageUrl: null, target: null,
            activeVariants: {}, viewportWidth: 1440, surface: { frameId: "landing/hero" } } }),
        });
        if (!response.ok) throw new Error(`Could not seed a thread (${response.status})`);
        return ((await response.json()) as { thread: { id: string } }).thread.id;
      });
      try {
        const threadsTab = page.getByRole("tab", { name: "Threads" });
        const chatTab = page.getByRole("tab", { name: "Chat" });
        const chat = page.locator("devroll-chat");
        const list = page.locator("devroll-thread-list");
        await expect(list.getByText("A different frame's thread")).toBeVisible();
        await chatTab.click();
        await expect(chatTab).toHaveAttribute("aria-selected", "true");
        await expect(chat.getByRole("textbox")).toBeVisible();
        await expect(chat.getByRole("textbox")).toHaveValue("");
        await expect(list).toBeHidden();
        await chatTab.press("ArrowLeft");
        await expect(threadsTab).toHaveAttribute("aria-selected", "true");
        await expect(list.getByText("A different frame's thread")).toBeVisible();
        await expect(chat).toBeHidden();
      } finally {
        await page.evaluate(async (threadId) => window.asPage(`/iteration/threads/${threadId}`, { method: "DELETE" }), id);
      }
    });

    test("the outline marks the chosen frame at both widths, then follows the canvas when it leaves view", async ({ page }) => {
      const name = example.name === "svelte" ? "hero" : example.variants.frame;
      for (const width of [1440, 820]) {
        await page.setViewportSize({ width, height: 900 });
        await openCanvas(page);
        const outline = page.getByRole("navigation", { name: "Pages and frames" });
        const part = outline.getByRole("group", { name, exact: true }).locator("button.outline-frame");
        const marked = outline.locator("button[data-here]");
        const heading = page.getByRole("complementary", { name: "Threads and chat" }).getByRole("heading", { name, exact: true });
        // In the narrow window the panel starts closed.
        if (width === 820) await page.getByRole("button", { name: "Show the panel" }).click();
        await part.click();
        await expect(heading).toBeVisible();
        await expect(marked).toHaveCount(1);
        await expect(part.and(marked)).toHaveCount(1);

        const canvas = page.getByRole("main", { name: "Canvas" });
        const bounds = await canvas.boundingBox();
        expect(bounds).not.toBeNull();
        await page.mouse.move(bounds!.x + 2, bounds!.y + 80);
        await page.mouse.wheel(0, -1800);
        await expect(part.and(marked)).toHaveCount(0);
        await expect(marked).toHaveCount(1);
        await expect(heading).toBeVisible();
      }
    });
  });
}
