import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { bearerAuthorization, daemonInfoSchema, feedbackListResponseSchema, parseMessage } from "@iterbar/core";
import { iterbarPaths } from "@iterbar/core/node";
import { APPS, projectRoot, startVite } from "./support/apps.js";

// A comment in the composer of a real vite dev page survives a reload while it is written and while it is sent.

const bar = (page: Page, selector: string) => page.locator("iterbar-bar").locator(selector);

test("a comment survives a reload while it is composed and while it is sent, and its retry files it once", async ({ page }) => {
  const app = APPS[0]!;
  // Told apart from what a failed run left in the app's store.
  const text = `Example comment kept across reloads ${Date.now()}`;
  const dev = await startVite(app, "dev");
  try {
    await page.goto(`${dev.origin}/`);
    await expect(bar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 20_000 });
    const info = parseMessage(daemonInfoSchema, JSON.parse(await readFile(iterbarPaths(await projectRoot(app)).daemonFile, "utf8")), "daemon info");
    const daemon = (path: string, method = "GET") =>
      fetch(`http://${info.host}:${info.port}${path}`, { method, headers: { authorization: bearerAuthorization(info.token) } });
    const filed = async () => {
      const response = await daemon("/feedback");
      return parseMessage(feedbackListResponseSchema, await response.json(), "feedback list").items.filter((item) => item.text === text);
    };
    const composer = bar(page, "[data-section=composer]");
    const box = bar(page, "[data-role=composer-text]");
    const send = bar(page, "[data-role=composer-send]");

    // During compose.
    await page.keyboard.press("c");
    await page.locator("#hero").click();
    await box.fill(text);
    const target = await bar(page, "[data-role=composer-target]").textContent();
    await page.reload();
    await expect(box).toHaveValue(text);
    await expect(bar(page, "[data-role=composer-target]")).toHaveText(target!);
    await expect(bar(page, "[data-role=composer-missing]")).toBeHidden();
    await expect(bar(page, "[data-role=pick-picked]")).toBeVisible();
    await expect(send).toHaveText("Send");
    await expect(bar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 20_000 });

    // During send: the daemon files the comment, and the page reloads before its answer arrives.
    let hold = true;
    await page.route(`http://${info.host}:${info.port}/feedback`, async (route) => {
      if (!hold || route.request().method() !== "POST") return route.continue();
      await route.fetch();
    });
    await send.click();
    await expect.poll(async () => (await filed()).length).toBe(1);
    hold = false;
    await page.reload();
    await expect(box).toHaveValue(text);
    await expect(bar(page, "[data-role=composer-error]")).toContainText("Unsent");
    await expect(send).toHaveText("Retry");
    await expect(bar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 20_000 });
    await send.click();
    await expect(composer).toBeHidden();
    expect(await filed()).toHaveLength(1);

    await page.reload();
    await expect(bar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 20_000 });
    await expect(composer).toBeHidden();

    // The app's store outlives the test, and other tests expect it without this comment.
    for (const { id } of await filed()) expect((await daemon(`/feedback/${id}`, "DELETE")).ok).toBe(true);
  } finally {
    await dev.stop();
  }
});
