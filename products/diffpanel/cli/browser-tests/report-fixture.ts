import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { startReviewDaemon } from "../src/serve/index.js";

const assets = fileURLToPath(new URL("../../web/dist/", import.meta.url));

export async function withReview(
  page: Page, api: APIRequestContext, review: { reviewId: string }, use: (url: string) => Promise<void>,
) {
  const home = await mkdtemp(join(tmpdir(), "diffpanel-browser-review-"));
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>> | undefined;
  try {
    daemon = await startReviewDaemon({ home, port: 0, assets });
    const response = await api.post(`${daemon.url}/api/reviews`, {
      headers: { authorization: `Bearer ${daemon.info.token}` }, data: review,
    });
    expect(response.status(), await response.text()).toBe(200);
    await page.goto(pathToFileURL(join(home, "open.html")).href);
    await expect(page).toHaveURL(`${daemon.url}/`);
    await use(`${daemon.url}/r/${review.reviewId}`);
  } finally {
    try {
      await daemon?.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}
