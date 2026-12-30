import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test as base } from "@playwright/test";
import { startReviewDaemon } from "../src/serve/index.js";

const assets = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const monday = JSON.parse(await readFile(new URL("../../examples/reports/monday-bundle.json", import.meta.url), "utf8"));

const test = base.extend<{ reviewUrl: string }>({
  async reviewUrl({ page, request }, use) {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-linked-reports-"));
    let daemon: Awaited<ReturnType<typeof startReviewDaemon>> | undefined;
    try {
      daemon = await startReviewDaemon({ home, port: 0, assets });
      const response = await request.post(`${daemon.url}/api/reviews`, {
        headers: { authorization: `Bearer ${daemon.info.token}` },
        data: monday,
      });
      expect(response.status()).toBe(200);
      await page.goto(pathToFileURL(join(home, "open.html")).href);
      await expect(page).toHaveURL(`${daemon.url}/`);
      await use(`${daemon.url}/r/${monday.reviewId}`);
    } finally {
      try {
        await daemon?.close();
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  },
});

test("follows Monday report links and opens a folded deep link on a fresh load", async ({ page, reviewUrl }) => {
  const detail = page.getByRole("article");
  const mainUrl = `${reviewUrl}/r/weekly-pulse`;
  expect((await page.goto(mainUrl))?.ok()).toBe(true);
  await detail.locator("#r-weekly-pulse--summary").getByRole("link", { name: "Build health" }).click();
  await expect(page).toHaveURL(`${reviewUrl}/r/build-health`);
  await detail.getByRole("row", { name: /^Tue / }).getByText("Stopped early").click();
  await expect(page).toHaveURL(`${reviewUrl}/r/flaky-tests/a/flaky-list`);
  await expect(detail.getByRole("region", { name: "Tests that flaked" })).toBeVisible();
  await detail.getByRole("button", { name: "Back to Build health" }).click();

  await detail.getByRole("link", { name: /^Flaky tests/ }).click();
  await expect(page).toHaveURL(`${reviewUrl}/r/flaky-tests`);
  const crumbs = detail.getByRole("navigation", { name: "Breadcrumb" });
  await expect(crumbs.getByRole("link")).toHaveText(["Monday review", "Weekly pulse", "Build health"]);
  await detail.getByRole("button", { name: "Back to Build health" }).click();
  await detail.getByRole("button", { name: "Back to Weekly pulse" }).click();
  await expect(page).toHaveURL(mainUrl);

  expect((await page.goto(`${reviewUrl}/r/worker-review/a/slow-run`))?.ok()).toBe(true);
  const row = detail.getByRole("row", { name: /example-run-7/ });
  await expect(detail.getByText("Run details")).toBeVisible();
  await expect(row).toBeInViewport();
  await expect(row).toBeFocused();
});
