// Comments on a place: the element, the message an agent gets, its picture and its pin.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentUserMessage } from "@devroll/harness";
import { addPlugin, changeView, checkPluginFolder } from "@designplane/core/node";
import { expect, test as baseTest, type Locator, type Page } from "@playwright/test";
import { LEFT_MESSAGE } from "../../vite/src/place-page.js";
import { writingAgent } from "./support/agent.js";
import { color } from "./support/color.js";
import { localServer, startPlaces, type PlacesServer } from "./support/places.js";

const support = join(dirname(fileURLToPath(import.meta.url)), "support");
const FILE = "src/design/assets.json";
const AGENT = "writing-agent";
const source = await readFile(join(support, "pebble-project/assets.json"), "utf8");

const test = baseTest.extend<{ agentChat: boolean }>({ agentChat: [true, { option: true }] });
let places: PlacesServer;
let heard: AgentUserMessage[];
test.beforeEach(async ({ agentChat }) => {
  heard = [];
  places = await startPlaces(null, "/", {
    [AGENT]: writingAgent({ kind: AGENT, file: FILE, contents: source, ready: Promise.resolve(), heard: (message) => void heard.push(message) }),
  }, undefined, agentChat);
});
test.afterEach(() => places.close());

type Theme = "light" | "dark";
const canvas = (page: Page) => page.getByRole("main", { name: "Canvas" });
const viewer = (page: Page) => page.getByRole("main", { name: "Viewer" });
const postIn = (box: Locator) => box.locator('article.tile[aria-label*="Tern · Pebble Post"]');
const inside = (tile: Locator) => tile.frameLocator("iframe").frameLocator("iframe");
const pins = (box: Locator | Page) => box.getByRole("button", { name: /^Open comment/ });
const comment = (page: Page) => page.getByRole("textbox", { name: "Comment", exact: true });

async function open(page: Page, theme: Theme = "light", size = { width: 1440, height: 900 }, saveAgent = true): Promise<void> {
  await changeView(places.root, { placeTheme: theme });
  await page.setViewportSize(size);
  await page.goto(await places.openUrl());
  await expect(page.getByRole("button", { name: "Open viewer" })).toHaveCount(2);
  if (!saveAgent) return;
  await page.evaluate(async (agent) => {
    const answer = await fetch("/iteration/defaults", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${sessionStorage.getItem("devroll:page-key")}` },
      body: JSON.stringify({ agent: { agent, homeId: null, model: null, permission: "edit" }, recipient: "built-in" }),
    });
    if (!answer.ok) throw new Error(`${answer.status} ${await answer.text()}`);
  }, AGENT);
}

async function openViewer(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Open viewer" }).first().click();
  const tile = postIn(viewer(page));
  await expect(inside(tile).locator("body")).toBeVisible();
  await expect(tile.locator(".state, .banner")).toHaveCount(0);
  return tile;
}

/** Where a spot of the plugin's page is on the screen, whatever the canvas is zoomed to. */
async function spot(tile: Locator, x: number, y: number): Promise<{ x: number; y: number; zoom: number }> {
  const frame = tile.locator("iframe");
  const box = (await frame.boundingBox())!;
  const zoom = box.width / Number(await frame.getAttribute("width"));
  return { x: box.x + x * zoom, y: box.y + y * zoom, zoom };
}
/** The element's box in the plugin's own page. */
const boxIn = (tile: Locator, selector: string) => inside(tile).locator(selector).first().evaluate((element) => {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
});

async function pick(page: Page, tile: Locator, x: number, y: number, tool = "Comment"): Promise<void> {
  await page.getByRole("toolbar", { name: "Canvas tools" }).getByRole("button", { name: tool, exact: true }).click();
  const at = await spot(tile, x, y);
  await page.mouse.move(at.x, at.y);
  await page.mouse.click(at.x, at.y);
}
async function send(page: Page, text: string): Promise<AgentUserMessage> {
  const before = heard.length;
  await comment(page).fill(text);
  await comment(page).press("Enter");
  await expect(comment(page)).toHaveCount(0);
  await expect.poll(() => heard.length).toBe(before + 1);
  return heard.at(-1)!;
}

/** The picture an agent got, or null. */
async function picture({ attachments = [] }: AgentUserMessage): Promise<Buffer | null> {
  expect(attachments.length).toBeLessThanOrEqual(1);
  const [first] = attachments;
  return first === undefined ? null : readFile(first.path);
}
const size = (png: Buffer | null) => [png!.readUInt32BE(16), png!.readUInt32BE(20)];

/** The pin's point is on the upper left corner of the element. */
async function expectPinAt(tile: Locator, selector: string): Promise<void> {
  await expect(pins(tile)).toHaveCount(1);
  await expect(async () => {
    const { x, y } = await boxIn(tile, selector);
    const wanted = await spot(tile, x, y);
    const pin = (await pins(tile).boundingBox())!;
    expect(Math.abs(pin.x - wanted.x)).toBeLessThan(2);
    // Near the top of its page the pin hangs below its point.
    expect(Math.min(Math.abs(pin.y + pin.height - wanted.y), Math.abs(pin.y - wanted.y))).toBeLessThan(2);
  }).toPass({ timeout: 10_000 });
}

const GROUND = { light: [244, 241, 234], dark: [29, 27, 24] };
const BADGE = { light: [31, 95, 120], dark: [124, 196, 220] };

for (const theme of ["light", "dark"] as const) {
  for (const width of [1440, 820]) {
    test(`a part and the whole page in ${theme}, in a window of ${width} px`, async ({ page }) => {
      const requests = new Set<string>();
      page.on("request", (request) => { if (/^https?:/.test(request.url())) requests.add(new URL(request.url()).host); });
      await open(page, theme, { width, height: 900 });
      const tile = await openViewer(page);

      const face = await boxIn(tile, ".face img");
      await pick(page, tile, face.x + 24, face.y + 24);
      const part = await send(page, "Make this larger");
      expect(part.text).toContain("Make this larger");
      // The badge, although the place was opened for the card.
      expect(part.text).toContain(`"filePath":"brand/badge-${theme}.svg","about":"asset:pebble/badge/tern","brand":"Tern","asset":"Badge","place":"Pebble Post","colors":"${theme}"`);
      expect(part.text).not.toContain("There is no picture");
      expect(size(await picture(part))).toEqual([48, 48]);
      expect(await color(page, await picture(part), 24, 24)).toEqual(BADGE[theme]);
      await expectPinAt(tile, ".face img");

      await page.getByRole("button", { name: /Back to scenes/ }).click();
      await expectPinAt(postIn(canvas(page)), ".face img");
      // Never on the asset itself.
      await expect(pins(page)).toHaveCount(1);
      if (width === 1440) await expect(page.getByRole("navigation", { name: "Pages and frames" }).getByRole("button", { name: /^Pebble Post and Pebble Notes .*1$/ })).toHaveCount(1);

      await openViewer(page);
      const body = await boxIn(tile, "body");
      await pick(page, tile, 4, 4);
      const whole = await send(page, "Calmer");
      expect(whole.text).toContain(`"filePath":"brand/card-${theme}.svg","about":"asset:pebble/card/tern"`);
      const [across, down] = size(await picture(whole));
      expect([Math.abs(across! - body.width) <= 1, Math.abs(down! - body.height) <= 1]).toEqual([true, true]);
      expect(await color(page, await picture(whole), 4, 4)).toEqual(GROUND[theme]);
      expect(await color(page, await picture(whole), Math.round(face.x) + 24, Math.round(face.y) + 24)).toEqual(BADGE[theme]);

      // The daemon, which serves the canvas, and the project's dev server.
      const devServer = new URL((await tile.locator("iframe").getAttribute("src"))!).host;
      expect([...requests].sort()).toEqual([new URL(page.url()).host, devServer].sort());
      await expect(page.getByText(/listening/i)).toHaveCount(0);
    });
  }
}

test.describe("without agent chat", () => {
  test.use({ agentChat: false });

  test("keeps a place comment and the pin without showing agent actions", async ({ page }) => {
    await open(page, "light", undefined, false);
    await expect(page.getByRole("button", { name: "Assets that are not made yet" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Agents" })).toHaveCount(0);
    const tile = await openViewer(page);
    await expect(page.getByRole("button", { name: "Select", exact: true })).toHaveCount(0);
    await pick(page, tile, 60, 60);
    const box = page.getByRole("region", { name: "Comment on this element" });
    await expect(box.locator(".recipient")).toHaveText("Outside agent");
    await comment(page).fill("Move this badge");
    await comment(page).press("Enter");
    await expect(comment(page)).toHaveCount(0);
    await expect(pins(tile)).toHaveCount(1);
    expect(heard).toEqual([]);
    const waiting = await page.evaluate(async () => {
      const response = await fetch("/iteration/wait", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${sessionStorage.getItem("devroll:page-key")}` },
        body: JSON.stringify({ agent: "test-agent", timeoutMs: 0 }),
      });
      if (!response.ok) throw new Error(await response.text());
      return response.json() as Promise<unknown>;
    });
    expect(waiting).toMatchObject({ deliveries: [{ thread: { messages: [{ text: "Move this badge", attachments: [{ kind: "screenshot" }] }] } }] });
    await expect(page.getByRole("tab", { name: "Comment", exact: true })).toHaveAttribute("aria-selected", "true");
    // The chat keeps its first messages in a part it hides once a thread is open.
    await expect(page.locator('devroll-chat [data-role="starter"]').filter({ visible: true })).toHaveCount(0);
    // Open another draft with no thread selected so the earlier comments must open the panel's Comment tab.
    await page.reload();
    await expect(page.getByRole("tab", { name: "Comment", exact: true })).toHaveCount(0);
    await openViewer(page);
    await pick(page, tile, 60, 60);
    await expect(page.getByRole("region", { name: "Earlier comments" })).toContainText("Move this badge");
  });
});

test("a first comment reaches the agent its box names, with no agent chosen before", async ({ page }) => {
  await open(page, "light", undefined, false);
  const tile = await openViewer(page);
  await pick(page, tile, 60, 60);
  const box = page.getByRole("region", { name: "Comment on this element" });
  await expect(box.locator(".recipient")).toHaveText("Writing agent");
  expect((await send(page, "Make it lighter")).text).toContain("Make it lighter");
});

test("a comment made in the scene, zoomed out, shows in the viewer too, and Select adds an element to a message", async ({ page }) => {
  await open(page, "dark");
  const tile = postIn(canvas(page));
  await expect(inside(tile).locator("body")).toBeVisible();
  const card = await boxIn(tile, ".picture img");
  await pick(page, tile, card.x + 40, card.y + 40);
  const message = await send(page, "Calmer");
  expect(message.text).toContain('"filePath":"brand/card-dark.svg"');
  expect(size(await picture(message))).toEqual([Math.round(card.width), Math.round(card.height)]);
  await expectPinAt(tile, ".picture img");

  const large = await openViewer(page);
  await expectPinAt(large, ".picture img");
  await pick(page, large, card.x + 40, card.y + 40, "Select");
  await expect(page.getByRole("button", { name: "Select", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("devroll-chat")).toBeVisible();
  // The arrows turn the viewer, Escape leaves the picking first.
  await viewer(page).focus();
  await page.keyboard.press("c");
  await page.keyboard.press("Escape");
  await expect(viewer(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Comment", exact: true })).toHaveAttribute("aria-pressed", "false");
});

for (const scheme of ["light", "dark"] as const) for (const width of [1440, 820]) {
  test(`a page that follows the computer's setting is drawn as it is seen, ${scheme}, in a window of ${width} px`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    places.hostile = `<!doctype html><html><head><style>
      body { margin: 0; height: 300px; background: rgb(250, 240, 230); } @media (prefers-color-scheme: dark) { body { background: rgb(20, 30, 40); } }
      p { width: 100px; height: 60px; margin: 0; background: rgb(200, 30, 30); }</style></head><body><p>Part</p></body></html>`;
    await open(page, scheme, { width, height: 900 });
    const tile = await openViewer(page);
    const seen = await inside(tile).locator("body").evaluate((body) => getComputedStyle(body).backgroundColor);
    // Beside the part, and in view: in the narrow window the page goes on under the panel.
    const beside = 180;
    expect((await spot(tile, beside, 0)).x).toBeLessThan((await viewer(page).boundingBox())!.x + (await viewer(page).boundingBox())!.width);
    await pick(page, tile, beside, 200);
    const whole = await picture(await send(page, "Whole"));
    expect(`rgb(${(await color(page, whole, beside, 200)).join(", ")})`).toBe(seen);
    await pick(page, tile, 80, 50);
    const part = await picture(await send(page, "Part"));
    expect(size(part)).toEqual([100, 60]);
    expect(await color(page, part, 90, 50)).toEqual([200, 30, 30]);
    await expect(pins(tile)).toHaveCount(2);
  });
}

test("the picture of a page with an outside picture in it asks nothing of the other address", async ({ page }) => {
  const outside = await localServer((_request, response) => {
    response.writeHead(200, { "content-type": "image/svg+xml", "access-control-allow-origin": "*" });
    response.end('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"/>');
  });
  try {
    places.hostile = `<!doctype html><html><body style="margin:0;height:300px;background:#fff"><p>Still here</p><img alt="" width="40" height="40" src="${outside.origin}/picture.svg"></body></html>`;
    await open(page);
    const tile = await openViewer(page);
    await pick(page, tile, 400, 250);
    expect(await picture(await send(page, "Whole"))).not.toBeNull();
    expect(outside.requests).toEqual([]);

    // Without the outer page's rule drawing it does ask, so the server above would have heard it.
    places.open = { outerRule: true };
    await page.reload();
    await pick(page, await openViewer(page), 400, 250);
    await send(page, "Whole again");
    expect(outside.requests).toContain("/picture.svg");
  } finally {
    await outside.close();
  }
});

test("a drawing picked by itself: the comment is sent, with its picture or the sentence that says why there is none", async ({ page, browserName }) => {
  places.hostile = '<!doctype html><html lang="en"><body style="margin:40px;height:300px"><svg width="40" height="40" viewBox="0 0 40 40"><rect x="10" y="10" width="20" height="20" fill="rgb(200, 30, 30)"/></svg></body></html>';
  await open(page);
  const tile = await openViewer(page);
  // Beside the shape, where the click is on the drawing itself.
  await pick(page, tile, 44, 44);
  const message = await send(page, "Bolder");
  await expectPinAt(tile, "svg");
  const chat = page.locator("devroll-chat article.message", { hasText: "Bolder" });
  if (browserName === "webkit") {
    expect(await picture(message)).toBeNull();
    // On a page that names its language the browser gives the drawing a style of its own, which its copy cannot have.
    expect(message.text.match(/There is no picture of the element: [^\n]*-webkit-locale[^\n]*\./g)).toHaveLength(1);
    await expect(chat).toContainText("There is no picture of the element:");
  } else {
    expect(message.text).not.toContain("There is no picture");
    expect(size(await picture(message))).toEqual([40, 40]);
    expect(await color(page, await picture(message), 20, 20)).toEqual([200, 30, 30]);
    await expect(chat).not.toContainText("There is no picture");
  }
});

test.describe("on a screen with double pixel density", () => {
  test.use({ deviceScaleFactor: 2 });
  test("the picture has every pixel of the screen", async ({ page }) => {
    await open(page);
    const tile = await openViewer(page);
    const face = await boxIn(tile, ".face img");
    await pick(page, tile, face.x + 24, face.y + 24);
    expect(size(await picture(await send(page, "Sharp")))).toEqual([96, 96]);
  });
});

test("after the page was left nothing can be picked, and the message stays", async ({ page }) => {
  places.hostile = '<!doctype html><html><head><meta http-equiv="refresh" content="1;url=/elsewhere"></head><body>Moves</body></html>';
  places.open = { sandbox: true };
  await open(page);
  await page.getByRole("button", { name: "Open viewer" }).first().click();
  const tile = postIn(viewer(page));
  const left = tile.frameLocator("iframe").getByText(LEFT_MESSAGE);
  await expect(left).toBeVisible();
  await pick(page, tile, 60, 40);
  await page.waitForTimeout(500);
  await expect(comment(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Comment", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(left).toBeVisible();
});

test("the comments of a removed place stay in the list with its name", async ({ page }) => {
  const folder = await mkdtemp(join(tmpdir(), "designplane-e2e-comments-"));
  try {
    await open(page);
    const tile = await openViewer(page);
    const face = await boxIn(tile, ".face img");
    await pick(page, tile, face.x + 24, face.y + 24);
    await send(page, "Make this larger");
    await page.getByRole("button", { name: /Back to scenes/ }).click();
    const list = page.getByRole("navigation", { name: "Pages and frames" });
    const gone = list.getByRole("region", { name: "Tern · Pebble Post" });
    await expect(gone).toHaveCount(0);

    await cp(join(support, "pebble"), join(folder, "pebble"), { recursive: true });
    const plugin = JSON.parse(await readFile(join(folder, "pebble/plugin.json"), "utf8")) as { places: { id: string }[] };
    plugin.places = plugin.places.filter(({ id }) => id !== "post");
    await writeFile(join(folder, "pebble/plugin.json"), JSON.stringify(plugin));
    await rm(join(folder, "pebble/post.html"));
    await addPlugin(await checkPluginFolder(join(folder, "pebble")), places.root);

    await expect(gone).toContainText("This place is gone. Its comments stay here.");
    await expect(pins(page)).toHaveCount(0);
    await expect(page.locator('article.tile[aria-label*="Tern · Pebble Notes"]')).toHaveCount(1);
    await gone.getByRole("button", { name: /Make this larger/ }).click();
    await expect(page.locator("devroll-chat article.message", { hasText: "Make this larger" })).toBeVisible();
    await expect(page.getByText("Tern · Pebble Post. This place is gone.")).toBeVisible();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
