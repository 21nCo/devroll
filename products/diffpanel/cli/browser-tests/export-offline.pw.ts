import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

// Opens each HTML export from disk with the network blocked, as it would open from a mail attachment or a backup.
type Input = { request: { reviewId: string }; decisions: unknown; reportId?: string; exportedAt: string };
const { renderExport } = (await import(new URL("../../web/dist/export/render.js", import.meta.url).href)) as {
  renderExport: (input: Input) => { html: string; json: string; files: { html: string } };
};

const example = async (name: string) => JSON.parse(await readFile(new URL(`../../examples/reports/${name}.json`, import.meta.url), "utf8"));
const monday = await example("monday-bundle");
const vite = await example("vite-week");
const EXPORTED_AT = "2026-12-20T09:21:00Z";
const decisions = {
  monday: await example("monday-decisions"),
  vite: { schema: "diffpanel.decisions/1", reviewId: vite.reviewId, revision: 1, snapshot: "0".repeat(64), state: "open", submittedAt: null, decisions: [], open: [], stale: [], summary: "No decisions." },
};

let directory: string;
test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "diffpanel-export-"));
});
test.afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function openExport(page: import("@playwright/test").Page, input: Input) {
  const { html, files } = renderExport(input);
  const file = join(directory, files.html);
  await writeFile(file, html);
  const requests: string[] = [];
  page.on("request", (request) => {
    if (!/^(file|data):/.test(request.url())) requests.push(request.url());
  });
  await page.route(/^https?:/, (route) => route.abort());
  expect((await page.goto(pathToFileURL(file).href))?.ok()).toBe(true);
  return { requests, file };
}

const EXAMPLES: [string, Input][] = [
  ["the Monday bundle", { request: monday, decisions: decisions.monday, exportedAt: EXPORTED_AT }],
  ["the Vite week report", { request: vite, decisions: decisions.vite, exportedAt: EXPORTED_AT }],
  ["one Monday report", { request: monday, decisions: decisions.monday, reportId: "build-health", exportedAt: EXPORTED_AT }],
];

for (const [name, input] of EXAMPLES) {
  test(`opens ${name} from disk with no request, styled, and every in-page anchor resolves`, async ({ page }) => {
    const opened = await openExport(page, input);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const dangling = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')]
        .filter((link) => !document.getElementById(decodeURIComponent(link.getAttribute("href")!.slice(1))))
        .map((link) => link.getAttribute("href")));
    expect(dangling).toEqual([]);
    expect(await page.locator('a[href^="#"]').count()).toBeGreaterThan(0);
    // The component styles and the font are in the file: the page is laid out as designed, not as plain HTML.
    expect(await page.locator("main").evaluate((element) => getComputedStyle(element).maxWidth)).toBe("1100px");
    expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toContain("Twenty One Native");
    expect(opened.requests).toEqual([]);
  });
}

test("sorts and filters a table and opens a folded section from a link, with the network blocked", async ({ page }) => {
  const opened = await openExport(page, EXAMPLES[0]![1]);

  const runs = page.locator("#r-build-health--runs");
  await runs.getByRole("button", { name: /^Minutes/ }).click();
  const values = () => runs.locator("tbody tr td:nth-child(3)").evaluateAll((cells) => cells.map((cell) => Number((cell as HTMLElement).dataset.v)));
  await expect(runs.getByRole("columnheader", { name: /Minutes/ })).toHaveAttribute("aria-sort", "descending");
  const sorted = await values();
  expect(sorted).toEqual([...sorted].sort((a, b) => b - a));
  await runs.getByRole("button", { name: /^Minutes/ }).click();
  await expect(runs.getByRole("columnheader", { name: /Minutes/ })).toHaveAttribute("aria-sort", "ascending");
  expect(await values()).toEqual([...sorted].reverse());

  const reports = page.locator("#r-weekly-pulse--reports-table");
  await reports.getByRole("searchbox").fill("flaky");
  await expect(reports.locator("tbody tr:visible")).toHaveCount(1);
  await expect(reports.locator("[data-count]")).toHaveText("1 of 4 rows");
  await reports.getByRole("searchbox").fill("");

  const details = page.locator("#r-worker-review--details");
  await expect(details).toHaveJSProperty("open", false);
  await page.locator('a[href="#r-worker-review--slow-run"]').first().click();
  await expect(details).toHaveJSProperty("open", true);
  const row = page.locator("#r-worker-review--slow-run");
  await expect(row).toBeVisible();
  await expect(row).toBeInViewport();
  await expect(row).toBeFocused();
  expect(opened.requests).toEqual([]);
});

test("opens on a link into a folded section", async ({ page }) => {
  const { html, files } = renderExport(EXAMPLES[0]![1]);
  const file = join(directory, `deep-${files.html}`);
  await writeFile(file, html);
  await page.goto(`${pathToFileURL(file).href}#r-worker-review--slow-run`);
  await expect(page.locator("#r-worker-review--details")).toHaveJSProperty("open", true);
  await expect(page.locator("#r-worker-review--slow-run")).toBeInViewport();
  await expect(page.locator("#r-worker-review--slow-run")).toBeFocused();
});

test("follows the system's light or dark setting, live, with the network blocked", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  const opened = await openExport(page, EXAMPLES[0]![1]);
  const colours = () => page.evaluate(() => ({
    scheme: getComputedStyle(document.documentElement).colorScheme,
    background: getComputedStyle(document.body).backgroundColor,
    text: getComputedStyle(document.body).color,
  }));
  const light = await colours();
  expect(light).toMatchObject({ scheme: "light", background: "rgb(252, 252, 252)" });

  await page.emulateMedia({ colorScheme: "dark" });
  const dark = await colours();
  expect(dark).toMatchObject({ scheme: "dark", background: "rgb(17, 17, 19)" });
  expect(dark.text).not.toBe(light.text);

  await page.emulateMedia({ colorScheme: "light" });
  expect(await colours()).toEqual(light);
  expect(opened.requests).toEqual([]);
});
