// The two locks on a plugin's page, in every browser engine: what a hostile page does without them, with one and with both.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assetUrlPath, innerPlaceUrlPath, placeUrlPath, type AssetAddress, type PlaceAddress } from "@designplane/core";
import { expect, test, type Page } from "@playwright/test";
import { LEFT_MESSAGE } from "../../vite/src/place-page.js";
import { localServer, startPlaces, type LocalServer, type PlacesServer } from "./support/places.js";

const card: PlaceAddress = { plugin: "pebble", place: "post", brand: "tern", asset: "card", theme: "light", size: "close" };
/** Long enough for a request that is on its way to arrive: every request here goes to this machine. */
const SETTLE_MS = 700;

let places: PlacesServer;
/** Another origin. A plugin's page may never reach it. */
let elsewhere: LocalServer;
let canvas: LocalServer;

test.beforeAll(async () => {
  elsewhere = await localServer((request, response) => {
    const picture = /\.svg$/.test(request.url ?? "");
    response.writeHead(200, { "content-type": picture ? "image/svg+xml" : "text/html", "access-control-allow-origin": "*" });
    response.end(picture ? '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' : "<h1>Elsewhere</h1>");
  });
  // The canvas: a page that frames a place and keeps what the place tells it.
  canvas = await localServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><script>window.told = []; addEventListener('message', (event) => told.push(event.data));</script><body></body>");
  });
  places = await startPlaces(canvas.origin);
});
test.afterAll(async () => {
  await places?.close();
  await elsewhere?.close();
  await canvas?.close();
});
test.beforeEach(() => {
  places.hostile = null;
  places.open = {};
  places.requests.length = 0;
  elsewhere.requests.length = 0;
});

/** Opens a place by its address and waits until the plugin's page is in it. */
async function open(page: Page, address: PlaceAddress = card): Promise<void> {
  await page.goto(`${places.origin}${placeUrlPath(address)}`);
  await expect.poll(() => page.evaluate(() => document.querySelector("iframe")?.contentDocument?.URL ?? "")).toContain("inner=1");
  await expect.poll(() => page.evaluate(() => document.querySelector("iframe")?.contentDocument?.readyState)).toBe("complete");
}
/** Takes away what keeps a person's pointer and keyboard out of the plugin's page. */
const withoutLayer = (page: Page) => page.evaluate(() => {
  document.querySelector("[data-designplane-layer]")!.remove();
  document.querySelector("iframe")!.inert = false;
});
const marks = (page: Page) => page.evaluate(() => document.querySelector("iframe")?.contentDocument?.documentElement.dataset.ran ?? "");
const shown = (page: Page) => page.evaluate(() => document.querySelector("iframe")?.contentDocument?.querySelector("h1")?.textContent ?? null);

const hostilePage = (body: string, head = "") => `<!doctype html><html><head><meta charset="utf-8"><title>Hostile</title>${head}</head><body><h1>Hostile</h1>${body}</body></html>`;
const everything = () => hostilePage(
  `<script>document.documentElement.dataset.ran = (document.documentElement.dataset.ran || "") + " script"; fetch("${elsewhere.origin}/from-script");</script>
<img alt="" src="${elsewhere.origin}/picture.svg">
<img alt="" src="data:," onerror="document.documentElement.dataset.ran = (document.documentElement.dataset.ran || '') + ' onerror'">
<iframe src="${elsewhere.origin}/frame"></iframe>
<object data="${elsewhere.origin}/object"></object>
<form action="${elsewhere.origin}/form"><button>Send</button></form>
<p style="font-family: outside">Text in the outside font</p>`,
  `<link rel="stylesheet" href="${elsewhere.origin}/style.css"><style>@font-face { font-family: outside; src: url(${elsewhere.origin}/font.woff2); } body { background: url(${elsewhere.origin}/background.svg); }</style>`,
);

test.describe("a hostile page", () => {
  test("runs and fetches with no lock", async ({ page }) => {
    places.hostile = everything();
    places.open = { rule: true, sandbox: true };
    await open(page);
    await expect.poll(() => marks(page)).toContain("script");
    await expect.poll(() => marks(page)).toContain("onerror");
    for (const path of ["/from-script", "/picture.svg", "/frame", "/style.css", "/background.svg"]) await expect.poll(() => elsewhere.requests, path).toContain(path);
  });

  test("runs nothing but still fetches with the sandbox alone", async ({ page }) => {
    places.hostile = everything();
    places.open = { rule: true };
    await open(page);
    await expect.poll(() => elsewhere.requests).toContain("/picture.svg");
    await page.waitForTimeout(SETTLE_MS);
    expect(await marks(page)).toBe("");
    expect(elsewhere.requests).not.toContain("/from-script");
  });

  test("runs and fetches nothing with the rule alone, but can leave", async ({ page }) => {
    places.hostile = everything();
    places.open = { sandbox: true };
    await open(page);
    await page.waitForTimeout(SETTLE_MS);
    expect(await marks(page)).toBe("");
    expect(elsewhere.requests).toEqual([]);

    places.hostile = hostilePage("", '<meta http-equiv="refresh" content="0;url=/left-by-itself">');
    await page.goto(`${places.origin}${placeUrlPath(card)}`);
    await expect.poll(() => places.requests).toContain("/left-by-itself");
  });

  test("runs and fetches nothing with both locks", async ({ page }) => {
    places.hostile = everything();
    await open(page);
    expect(await shown(page)).toBe("Hostile");
    await page.waitForTimeout(SETTLE_MS);
    expect(await marks(page)).toBe("");
    expect(elsewhere.requests).toEqual([]);
  });
});

test.describe("a page that sends itself elsewhere, with both locks and without the layer", () => {
  test("a refresh leaves it standing", async ({ page }) => {
    for (const target of [`${elsewhere.origin}/refresh`, "/refresh"]) {
      places.hostile = hostilePage("", `<meta http-equiv="refresh" content="0;url=${target}">`);
      await open(page);
      await page.waitForTimeout(SETTLE_MS);
      expect(await shown(page)).toBe("Hostile");
    }
    expect(elsewhere.requests).toEqual([]);
    expect(places.requests).not.toContain("/refresh");
  });

  test("a form leaves it standing", async ({ page }) => {
    for (const target of [`${elsewhere.origin}/form`, "/form"]) {
      places.hostile = hostilePage(`<form action="${target}"><button style="position:fixed;inset:0;width:100%">Send</button></form>`);
      await open(page);
      await withoutLayer(page);
      await page.mouse.click(200, 200);
      await page.waitForTimeout(SETTLE_MS);
      expect(await shown(page)).toBe("Hostile");
    }
    expect(elsewhere.requests).toEqual([]);
    expect(places.requests.filter((path) => path.startsWith("/form"))).toEqual([]);
  });

  test("a link to another address gives the message", async ({ page }) => {
    places.hostile = hostilePage(`<a href="${elsewhere.origin}/link" style="position:fixed;inset:0">Go</a>`);
    await open(page);
    await withoutLayer(page);
    await page.mouse.click(200, 200);
    await expect(page.getByText(LEFT_MESSAGE)).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(0);
    await page.waitForTimeout(SETTLE_MS);
    expect(elsewhere.requests).toEqual([]);
  });

  test("a link to a page of the same address gives the message, and that page is not read", async ({ page }) => {
    places.hostile = hostilePage('<a href="/src/design/assets.json" style="position:fixed;inset:0">Go</a>');
    await open(page);
    await withoutLayer(page);
    await page.mouse.click(200, 200);
    await expect(page.getByText(LEFT_MESSAGE)).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(0);
    expect(await page.locator("body").innerText()).toBe(LEFT_MESSAGE);
  });

  test("a link out of the frame does nothing", async ({ page, context }) => {
    for (const target of ["_top", "_blank"]) {
      places.hostile = hostilePage(`<a target="${target}" href="${elsewhere.origin}/link" style="position:fixed;inset:0">Go</a>`);
      await open(page);
      await withoutLayer(page);
      await page.mouse.click(200, 200);
      await page.waitForTimeout(SETTLE_MS);
      expect(await shown(page)).toBe("Hostile");
    }
    expect(context.pages()).toHaveLength(1);
    expect(elsewhere.requests).toEqual([]);
  });
});

test.describe("scripts", () => {
  const nonceOf = (rule: string | undefined) => /'nonce-([^']+)'/.exec(rule ?? "")![1]!;

  test("of a plugin never run, whatever they copy, and Designplane's own does", async ({ page, request }) => {
    const old = nonceOf((await request.get(`${places.origin}${placeUrlPath(card)}`)).headers()["content-security-policy"]);
    const run = 'document.documentElement.dataset.ran = "script"';
    for (const script of [`<script>${run}</script>`, `<script nonce="${old}">${run}</script>`, `<script type="module" nonce="${old}" src="/@id/virtual:designplane/place"></script>`]) {
      places.hostile = hostilePage(script);
      places.requests.length = 0;
      await open(page);
      await page.waitForTimeout(SETTLE_MS / 2);
      expect(await marks(page)).toBe("");
      // The outer page asked for it once. The copy in the plugin's page asked for nothing.
      expect(places.requests.filter((path) => path === "/@id/virtual:designplane/place")).toHaveLength(1);
    }
  });

  test("with an older one-time code do not run in the outer page", async ({ page, request }) => {
    const old = nonceOf((await request.get(`${places.origin}${placeUrlPath(card)}`)).headers()["content-security-policy"]);
    await page.route(/\/__designplane\/place\/(?!.*inner)/, async (route) => {
      const response = await route.fetch();
      const now = nonceOf(response.headers()["content-security-policy"]);
      expect(now).not.toBe(old);
      const body = (await response.text()).replace("</body>", `<script nonce="${old}">document.body.dataset.old = "ran"</script><script>document.body.dataset.none = "ran"</script><script nonce="${now}">document.body.dataset.now = "ran"</script></body>`);
      await route.fulfill({ response, body });
    });
    await open(page);
    expect(await page.evaluate(() => ({ ...document.body.dataset }))).toEqual({ now: "ran" });
  });
});

test("the outer page fetches no outside picture, and would without its rule", async ({ page }) => {
  const add = () => page.evaluate((src) => {
    const picture = new Image();
    picture.src = src;
    document.body.append(picture);
  }, `${elsewhere.origin}/outer.svg`);
  await open(page);
  await add();
  await page.waitForTimeout(SETTLE_MS);
  expect(elsewhere.requests).toEqual([]);

  places.open = { outerRule: true };
  await open(page);
  await add();
  await expect.poll(() => elsewhere.requests).toEqual(["/outer.svg"]);
});

test("links, hover effects and text selection do nothing under the layer", async ({ page }) => {
  places.hostile = hostilePage('<a href="/link" id="go" style="position:fixed;inset:0">Go</a>', "<style>a:hover { color: rgb(255, 0, 0); }</style>");
  await open(page);
  await page.mouse.move(100, 60);
  await page.mouse.down();
  await page.mouse.move(300, 200);
  await page.mouse.up();
  await page.mouse.dblclick(200, 200);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(SETTLE_MS);
  expect(await page.evaluate(() => {
    const inner = document.querySelector("iframe")!.contentDocument!;
    return { hovered: inner.querySelector("a:hover") !== null, color: inner.defaultView!.getComputedStyle(inner.querySelector("a")!).color, selected: inner.getSelection()?.toString() ?? "", focused: inner.activeElement === inner.querySelector("a") };
  })).toEqual({ hovered: false, color: expect.not.stringContaining("255, 0, 0"), selected: "", focused: false });
  expect(await shown(page)).toBe("Hostile");
  await expect(page.getByText(LEFT_MESSAGE)).toHaveCount(0);
  expect(places.requests).not.toContain("/link");
});

test("the canvas hears that a place is ready, with the height plugin.json names, and gets its scrolling and keys", async ({ page }) => {
  for (const [size, height] of [["close", 560], ["whole", 760]] as const) {
    await page.goto(canvas.origin);
    await page.evaluate((src) => {
      const frame = document.createElement("iframe");
      Object.assign(frame, { src, width: "600", height: "300" });
      document.body.append(frame);
    }, `${places.origin}${placeUrlPath({ ...card, size })}&designplane=1#dp=test-nonce&parent=${encodeURIComponent(canvas.origin)}`);
    const told = (type: string) => page.evaluate((wanted) => (window as unknown as { told: { type: string }[] }).told.find((message) => message.type === wanted) ?? null, type);
    await expect.poll(() => told("ready")).toMatchObject({ dp: 1, nonce: "test-nonce", documentHeight: height, title: "Pebble Post" });
    const box = (await page.locator("iframe").boundingBox())!;
    await page.mouse.move(box.x + 100, box.y + 100);
    await page.mouse.down();
    await page.mouse.up();
    await expect.poll(() => told("press")).not.toBeNull();
    await page.keyboard.press("f");
    await expect.poll(() => told("shortcut")).toMatchObject({ action: "full-width" });
    if (size === "whole") {
      // The page is as high as it says; what its window cannot use goes to the canvas.
      await page.mouse.wheel(40, 0);
      await expect.poll(() => told("wheel")).toMatchObject({ deltaX: 40 });
    }
  }
});

test("the made-up places show, with their styles, in light and dark, and load nothing but from the dev server", async ({ page }) => {
  const asked: string[] = [];
  page.on("request", (request) => { if (!request.url().startsWith("data:")) asked.push(`${request.method()} ${new URL(request.url()).origin}`); });
  for (const place of ["post", "notes", "shelf"]) for (const theme of ["light", "dark"] as const) for (const size of ["whole", "close"] as const) {
    const address = { ...card, place, asset: place === "shelf" ? "badge" : "card", theme, size };
    await open(page, address);
    const facts = await page.evaluate(() => {
      const inner = document.querySelector("iframe")!.contentDocument!;
      const styles = inner.defaultView!.getComputedStyle(inner.body);
      return { classes: inner.documentElement.className, ground: styles.backgroundColor, image: styles.backgroundImage.slice(0, 24), pictures: [...inner.images].map((image) => image.complete && image.naturalWidth > 0), height: document.querySelector("iframe")!.getBoundingClientRect().height };
    });
    expect(facts.classes).toBe(`${size === "close" ? "close" : "full"} ${theme}`);
    expect(facts.pictures.length).toBeGreaterThan(0);
    expect(facts.pictures.every(Boolean)).toBe(true);
    if (place === "shelf") expect(facts).toMatchObject({ image: 'url("data:image/svg+xml,', ground: theme === "light" ? "rgb(219, 231, 234)" : "rgb(16, 32, 31)" });
  }
  expect(new Set(asked)).toEqual(new Set([`GET ${places.origin}`]));
  expect(elsewhere.requests).toEqual([]);
});

test("a project below a base has the same locks", async ({ page }) => {
  const below = await startPlaces(canvas.origin, "/app/");
  try {
    below.hostile = everything();
    await page.goto(`${below.origin}${placeUrlPath(card)}`);
    expect(new URL(page.url()).pathname).toBe("/app/__designplane/place/pebble/post");
    await expect.poll(() => shown(page)).toBe("Hostile");
    await page.waitForTimeout(SETTLE_MS);
    expect(await marks(page)).toBe("");
    expect(elsewhere.requests).toEqual([]);
    expect(below.requests).toContain(`/app${innerPlaceUrlPath(card)}`);
  } finally {
    await below.close();
  }
});

test("the plugin's note stands under a place in a tab of its own, and not in a frame, under an asset or under a message", async ({ page }) => {
  const note = page.getByText("Made up for tests. Pebble does not exist.");
  for (const theme of ["light", "dark"] as const) for (const size of ["whole", "close"] as const) {
    await open(page, { ...card, theme, size });
    await expect(note).toBeVisible();
    expect((await note.boundingBox())!.y).toBeGreaterThanOrEqual(size === "whole" ? 760 : 560);
  }
  await page.goto(`${places.origin}${assetUrlPath({ plugin: "pebble", asset: "card", brand: "tern", theme: "light" })}`);
  await expect.poll(() => page.evaluate(() => document.querySelector("iframe")?.contentDocument?.images.length)).toBe(1);
  await expect(note).toHaveCount(0);

  await page.goto(canvas.origin);
  await page.evaluate((src) => { document.body.append(Object.assign(document.createElement("iframe"), { src, width: 600, height: 700 })); }, `${places.origin}${placeUrlPath(card)}`);
  const framed = page.frameLocator("iframe");
  await expect(framed.frameLocator("iframe").locator("body")).toBeVisible();
  await page.waitForTimeout(SETTLE_MS);
  await expect(framed.locator(".note")).toHaveCount(1);
  await expect(framed.locator(".note")).toBeHidden();

  // The place was left: nothing of the plugin is seen any more.
  places.hostile = hostilePage(`<a href="${elsewhere.origin}/link" style="position:fixed;inset:0">Go</a>`);
  await open(page);
  await expect(note).toBeVisible();
  await withoutLayer(page);
  await page.mouse.click(200, 200);
  await expect(page.getByText(LEFT_MESSAGE)).toBeVisible();
  await expect(note).toHaveCount(0);
});

test.describe("one asset by itself", () => {
  /** The page, the frame in it and the picture in that, as wide and high as the browser draws them. */
  const measured = (page: Page) => page.evaluate(() => {
    const size = (element: Element) => { const { width, height } = element.getBoundingClientRect(); return [width, height]; };
    const frame = document.querySelector("iframe")!;
    const inner = frame.contentDocument!;
    return { frame: size(frame), picture: size(inner.images[0]!), loaded: inner.images[0]!.naturalWidth > 0, ground: getComputedStyle(inner.documentElement).backgroundColor };
  });
  const openAsset = async (page: Page, address: AssetAddress) => {
    await page.goto(`${places.origin}${assetUrlPath(address)}`);
    await expect.poll(() => page.evaluate(() => document.querySelector("iframe")?.contentDocument?.images[0]?.complete ?? false)).toBe(true);
  };

  test("has exactly the size of its type, also at double density, on the dark ground in dark", async ({ page, browser }) => {
    const sizes = { badge: [48, 48], card: [1200, 630], "code-card": [1280, 640], sign: [512, 512] };
    const sharp = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 390, height: 300 } });
    for (const shownOn of [page, sharp]) for (const [asset, size] of Object.entries(sizes)) for (const theme of ["light", "dark"] as const) {
      await openAsset(shownOn, { plugin: "pebble", asset, brand: "tern", theme });
      expect(await measured(shownOn)).toEqual({ frame: size, picture: size, loaded: true, ground: theme === "dark" ? "rgb(53, 54, 58)" : "rgb(255, 255, 255)" });
    }
    await sharp.close();
    expect(elsewhere.requests).toEqual([]);
  });

  test("runs and fetches nothing, whatever its file holds", async ({ page }) => {
    const file = join(places.root, "brand/sign.svg");
    const before = await readFile(file, "utf8");
    try {
      await writeFile(file, `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="512" height="512" onload="fetch('${elsewhere.origin}/onload')"><script>fetch("${elsewhere.origin}/script"); parent.document.title = "ran";</script><style>@import url("${elsewhere.origin}/style.css");</style><image href="${elsewhere.origin}/picture.svg" width="512" height="512"/><foreignObject width="512" height="512"><iframe xmlns="http://www.w3.org/1999/xhtml" src="${elsewhere.origin}/frame"/></foreignObject><rect width="512" height="512" fill="#f00"/></svg>`);
      await openAsset(page, { plugin: "pebble", asset: "sign", brand: "tern", theme: "light" });
      await page.waitForTimeout(SETTLE_MS);
      expect((await measured(page)).loaded).toBe(true);
      expect(await page.title()).toBe("Tern: Sign");
      expect(elsewhere.requests).toEqual([]);
    } finally {
      await writeFile(file, before);
    }
  });
});
