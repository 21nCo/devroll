import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import type { ReportBlock, ReviewDecisions, ReviewRequest } from "diffpanel";

const { renderExport } = (await import(new URL("../../web/dist/export/render.js", import.meta.url).href)) as {
  renderExport: (input: { request: ReviewRequest; decisions: ReviewDecisions; exportedAt: string }) => { html: string };
};
const example = async (name: string) => JSON.parse(await readFile(new URL(`../../examples/reports/${name}.json`, import.meta.url), "utf8"));
const monday: ReviewRequest = await example("monday-bundle");
const decisions: ReviewDecisions = await example("monday-decisions");

const table: ReportBlock = {
  type: "table",
  title: "CI health by repository",
  columns: [
    "Repository and default branch",
    "Successful workflow runs this week",
    "Failed workflow runs this week",
    "Cancelled workflow runs this week",
    "Median build duration (minutes)",
    "Median wait before a runner started",
    "Slowest build duration (minutes)",
    "Change since last week's report",
  ].map((label) => ({ label })),
  rows: [{ id: "ci-example", cells: ["example/test-app · main", "24", "3", "1", "12", "2", "32", "+4 runs"] }],
};
const request: ReviewRequest = {
  ...monday,
  items: [
    ...monday.items.map((item) => item.type === "report" && item.id === "build-health"
      ? { ...item, report: { ...item.report, blocks: [...item.report.blocks, table] } }
      : item),
    ...["Queue depth", "Runner capacity", "Release cadence"].map((title, index) => ({
      type: "report" as const,
      id: `ci-extra-${index}`,
      title,
      summary: "Example weekly report",
      report: { source: "Example CI", blocks: [{ type: "text" as const, text: "No action needed this week." }] },
    })),
  ],
};

async function openExport(page: Page, testInfo: TestInfo, width: number, height: number) {
  const file = testInfo.outputPath("weekly-report.html");
  await writeFile(file, renderExport({ request, decisions, exportedAt: monday.createdAt }).html);
  await page.setViewportSize({ width, height });
  await page.route(/^https?:/, (route) => route.abort());
  await page.goto(pathToFileURL(file).href);
  await page.evaluate(async () => { await document.fonts.ready; });
}

for (const [width, height] of [[1440, 1000], [1920, 1080]] as const) {
  test(`contains a wide report export at ${width}×${height}`, async ({ page }, testInfo) => {
    await openExport(page, testInfo, width, height);

    const documentFits = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    expect(await documentFits()).toBe(true);

    const strip = page.getByRole("region", { name: "Report cards" });
    await expect(strip.getByRole("link")).toHaveCount(8);
    const cards = strip.locator(".cards");
    expect(await cards.evaluate((element) => element.scrollWidth)).toBeGreaterThan(await cards.evaluate((element) => element.clientWidth));
    await cards.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
    await expect(strip.getByRole("link", { name: /Release cadence/ })).toBeInViewport();

    const scrollBox = page.locator('[data-block="table"]').getByRole("region", { name: table.title });
    await expect(scrollBox.getByRole("columnheader")).toHaveCount(8);
    expect(await scrollBox.evaluate((element) => element.scrollWidth)).toBeGreaterThan(await scrollBox.evaluate((element) => element.clientWidth));

    await scrollBox.scrollIntoViewIfNeeded();
    const lastCell = scrollBox.getByRole("cell", { name: "+4 runs", exact: true });
    await expect(lastCell).not.toBeInViewport();
    await scrollBox.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
    // Scroll positions are whole pixels, so a fractional table width can leave a sliver of the cell hidden.
    await expect(lastCell).toBeInViewport({ ratio: 0.99 });
    expect(await scrollBox.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    expect(await documentFits()).toBe(true);
  });
}

test("scrolls the report cards and a wide table sideways with the mouse wheel", async ({ page }, testInfo) => {
  await openExport(page, testInfo, 1440, 1000);

  const strip = page.getByRole("region", { name: "Report cards" });
  const scrollBox = page.locator('[data-block="table"]').getByRole("region", { name: table.title });
  for (const [box, last] of [
    [strip.locator(".cards"), strip.getByRole("link", { name: /Release cadence/ })],
    [scrollBox, scrollBox.getByRole("cell", { name: "+4 runs", exact: true })],
  ] as const) {
    // Hovering brings the box into view and fails if something else covers it.
    await box.hover();
    await expect(last).not.toBeInViewport({ ratio: 0.99 });
    await page.mouse.wheel(5_000, 0);
    // As above, a fractional width can leave a sliver hidden at the end of the scroll.
    await expect(last).toBeInViewport({ ratio: 0.99 });
  }
});
