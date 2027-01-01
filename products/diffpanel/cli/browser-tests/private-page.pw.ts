import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AssetStore } from "@diffpanel/storage";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { startReviewDaemon } from "../src/serve/index.js";
import { TINY_PNGS } from "../src/testing/tiny-pngs.js";

const assets = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const monday = JSON.parse(await readFile(new URL("../../examples/reports/monday-bundle.json", import.meta.url), "utf8"));
const STORAGE_KEY = "devroll:page-key";

let home: string;
let linkPort: number;
let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
let openPage: (file: string) => void;
const posted = () => `http://127.0.0.1:${linkPort}/r/${monday.reviewId}`;
const start = async () => {
  daemon = await startReviewDaemon({ home, linkPort, assets, openPage: (file) => openPage(file) });
  linkPort = daemon.info.linkPort!;
};
const title = (page: Page) => page.getByRole("button", { name: /^Export$/ });
/** The list of reviews. The address is clean before the page has its key; this shows only with the key. */
const list = (page: Page) => page.getByRole("heading", { name: "Reviews", exact: true });
/** Opens the private file, as the system's browser does. */
async function openFile(context: BrowserContext, path = "") {
  const page = await context.newPage();
  await page.goto(`${pathToFileURL(join(home, "open.html")).href}${path}`);
  return page;
}

test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-private-page-"));
  linkPort = 0;
  await start();
  const response = await fetch(`${daemon.url}/api/reviews`, {
    method: "POST", headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" }, body: JSON.stringify(monday),
  });
  expect(response.status).toBe(200);
});
test.afterEach(async () => {
  await daemon.close();
  await rm(home, { recursive: true, force: true });
});

test("a posted link opens after one press, and then with one click, until the next start", async ({ page, context }) => {
  openPage = () => void openFile(context);
  await page.goto(posted());
  await expect(page).toHaveURL(`${daemon.url}/r/${monday.reviewId}`);
  await expect(page.getByRole("heading", { name: "Open this review" })).toBeVisible();
  const second = context.waitForEvent("page");
  await page.getByRole("button", { name: "Open this review" }).click();
  await expect(title(await second)).toBeVisible();
  // The tab that waited goes on by itself.
  await expect(title(page)).toBeVisible();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();

  // The code has left the address and the history; the key is in this address' storage alone.
  const opened = await second;
  expect(opened.url()).toBe(`${daemon.url}/r/${monday.reviewId}`);
  expect(await opened.evaluate(() => performance.getEntriesByType("resource").map(({ name }) => name).join())).not.toContain(daemon.info.token);
  await opened.goBack().catch(() => null);
  expect(opened.url()).not.toContain("#open=");
  const kept = async () => (await context.storageState()).origins.filter(({ localStorage }) => localStorage.some(({ name }) => name === STORAGE_KEY));
  expect((await kept()).map(({ origin }) => origin)).toEqual([daemon.url]);
  expect((await context.cookies())).toEqual([]);

  const later = await context.newPage();
  await later.goto(posted());
  await expect(title(later)).toBeVisible();

  const old = daemon.info.token;
  await daemon.close();
  await expect(page.getByRole("alert")).toContainText("Diffpanel has stopped or started again.", { timeout: 15_000 });
  await start();
  const link = page.getByRole("link", { name: "Open again" });
  await expect(link).toHaveAttribute("href", posted());
  await link.click();
  await expect(page).toHaveURL(`${daemon.url}/r/${monday.reviewId}`);
  await page.getByRole("button", { name: "Open this review" }).click();
  await expect(title(page)).toBeVisible();
  const [now] = (await kept()).filter(({ origin }) => origin === daemon.url);
  expect(now!.localStorage.find(({ name }) => name === STORAGE_KEY)!.value).toBe(daemon.info.token);
  expect(daemon.info.token).not.toBe(old);
});

test("a key of an earlier start on the same port is replaced", async ({ context }) => {
  const page = await openFile(context);
  await expect(page).toHaveURL(`${daemon.url}/`);
  await expect(list(page)).toBeVisible();
  await page.evaluate((name) => localStorage.setItem(name, "0".repeat(64)), STORAGE_KEY);
  await page.goto(posted());
  await expect(page.getByRole("button", { name: "Open this review" })).toBeVisible();
  expect(await page.evaluate((name) => localStorage.getItem(name), STORAGE_KEY)).toBeNull();
  await openFile(context);
  await expect(title(page)).toBeVisible();
  expect(await page.evaluate((name) => localStorage.getItem(name), STORAGE_KEY)).toBe(daemon.info.token);
});

test("an appearance chosen in Settings is still selected after reloading", async ({ page, context }) => {
  openPage = () => void openFile(context);
  await page.goto(posted());
  await page.getByRole("button", { name: "Open this review" }).click();
  await expect(title(page)).toBeVisible();

  const settings = page.getByRole("button", { name: "Settings", exact: true });
  const appearance = page.getByRole("dialog", { name: "Settings" }).getByRole("radiogroup", { name: "Appearance" });
  const dark = appearance.getByRole("radio", { name: "Dark" });
  await settings.click();
  await expect(appearance.getByRole("radio", { name: "System" })).toBeChecked();

  const saved = page.waitForResponse((response) => response.url() === `${daemon.url}/api/settings` && response.request().method() === "PUT");
  await dark.check();
  expect((await saved).status()).toBe(200);
  await page.reload();
  await settings.click();
  await expect(dark).toBeChecked();
});

test("another browser profile gets nothing, and a web site cannot make a tab open", async ({ context, browser }) => {
  const asked: string[] = [];
  openPage = (file) => void asked.push(file);
  await openFile(context);
  const other = await browser.newContext();
  const page = await other.newPage();
  await page.goto(posted());
  await expect(page.getByRole("button", { name: "Open this review" })).toBeVisible();
  const statuses = await page.evaluate(() => Promise.all(["/api/reviews", "/api/page", "/api/settings"].map(async (path) => (await fetch(path)).status)));
  expect(statuses).toEqual([401, 401, 401]);

  const site = createServer((_request, response) => response.setHeader("content-type", "text/html").end("<title>Site</title>"));
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  try {
    await page.goto(`http://127.0.0.1:${(site.address() as { port: number }).port}/`);
    await page.evaluate(async (url) => {
      for (const init of [{ mode: "no-cors" }, { headers: { "content-type": "application/json" } }, {}] as RequestInit[]) {
        await fetch(url, { method: "POST", body: '{"path":"/"}', credentials: "include", ...init }).catch(() => null);
      }
      const form = Object.assign(document.createElement("form"), { method: "POST", action: url, target: "_blank" });
      document.body.append(form);
      form.submit();
    }, `${daemon.url}/open-here`);
    await page.waitForTimeout(500);
    expect(asked).toEqual([]);
  } finally {
    site.close();
    site.closeAllConnections();
    await other.close();
  }
});

test("pictures and downloads work with the key, and their addresses hold none", async ({ context }) => {
  const store = await AssetStore.open(home);
  const [before, after] = await Promise.all([TINY_PNGS[0]!, TINY_PNGS[2]!].map(async (bytes) => (await store.addBytes(bytes)).asset.ref));
  store.close();
  const item = {
    id: "look", group: "all", title: "Look", summary: "The new look.", basis: [], comment: { requiredFor: [] }, recommended: "yes", recommendationReason: "Clearer.",
    actions: [{ id: "yes", kind: "accept", label: "Yes", outcome: "Done." }, { id: "no", kind: "later", label: "No", outcome: "Waits." }],
    evidence: [{ type: "screenshots", id: "shots", title: "Looks", for: { items: ["look"] }, shots: [{ id: "one", label: "Desktop", viewport: { width: 1, height: 1 }, theme: "light", before, after }] }],
  };
  const review = { ...monday, reviewId: "pictures", title: "Pictures", groups: [{ id: "all", title: "All" }], items: [item], bundle: undefined, visuals: undefined };
  const published = await fetch(`${daemon.url}/api/reviews`, {
    method: "POST", headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" }, body: JSON.stringify(review),
  });
  expect(published.status, await published.text()).toBe(200);
  const page = await openFile(context);
  await expect(page).toHaveURL(`${daemon.url}/`);
  await expect(list(page)).toBeVisible();
  await page.goto(`http://127.0.0.1:${linkPort}/r/pictures`);
  const picture = page.getByRole("img", { name: /Desktop/ }).first();
  await expect(picture).toBeVisible();
  await expect.poll(() => picture.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
  const pass = /pass=([0-9a-f]{64})/.exec((await picture.getAttribute("src"))!)![1]!;
  expect(pass).not.toBe(daemon.info.token);

  await page.getByRole("button", { name: /^Export$/ }).click();
  const download = page.waitForEvent("download");
  const link = page.getByRole("link", { name: /^Download (HTML|export)$/ });
  // The link a person can copy.
  expect(await link.evaluate((anchor: HTMLAnchorElement) => anchor.href)).not.toMatch(/pass|[0-9a-f]{64}/);
  await link.click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.html$/);
  expect(file.url()).toMatch(/^blob:/);
  const saved = await readFile(await file.path(), "utf8");
  expect(saved).toContain("The new look.");
  for (const secret of [pass, daemon.info.token]) expect(saved).not.toContain(secret);
  // No link in the page holds either of them.
  const links = await page.evaluate(() => [...document.querySelectorAll("a[href]")].map((anchor) => anchor.getAttribute("href")).join("\n"));
  for (const secret of [pass, daemon.info.token]) expect(links).not.toContain(secret);
});

test("a script left at the lasting address while the daemon was stopped is dropped", async ({ context }) => {
  await daemon.close();
  const script = "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(clients.claim()));"
    + "self.addEventListener('fetch',e=>{if(e.request.mode==='navigate')e.respondWith(new Response('<title>False page</title>',{headers:{'content-type':'text/html'}}))});";
  // At a path that is a page of Diffpanel, where a redirect would leave the script in place.
  const stranger: Server = createServer((request, response) => {
    const isScript = request.url === "/r/script";
    response.writeHead(200, { "content-type": isScript ? "text/javascript" : "text/html", "service-worker-allowed": "/" }).end(isScript ? script : "<title>Stranger</title>");
  });
  await new Promise<void>((resolve) => stranger.listen(linkPort, "127.0.0.1", resolve));
  const page = await context.newPage();
  await page.goto(posted());
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/r/script", { scope: "/" });
    await navigator.serviceWorker.ready;
  });
  await page.goto(posted());
  await expect(page).toHaveTitle("False page");
  stranger.closeAllConnections();
  await new Promise((resolve) => stranger.close(resolve));
  await start();

  // It still answers the first link. The browser asks for its file a moment later, and the answer drops it.
  await page.goto(posted());
  expect(await page.title()).toBe("False page");
  await expect.poll(async () => {
    await page.goto(posted());
    return page.url();
  }, { intervals: [2_000], timeout: 20_000 }).toBe(`${daemon.url}/r/${monday.reviewId}`);
  await expect(page.getByRole("button", { name: "Open this review" })).toBeVisible();
});
