import type { Page } from "@playwright/test";
import { fakeDaemon } from "./support/fake-daemon.js";
import { expect, inBar, mountBar, openPanel, test } from "./support/fixtures.js";

// The draft tray after a page reload.

const PROJECT = "/fake/project";

async function draft(page: Page, selector: string, text: string): Promise<void> {
  await page.locator(selector).click();
  const box = inBar(page, "[data-role=composer-text]");
  await box.fill(text);
  await box.press("Control+Enter");
  await expect(inBar(page, "[data-section=composer]")).toBeHidden();
}

test("drafts survive a reload in order, and one whose element is gone says so and still sends", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  const mount = () => mountBar(page, { daemonUrl: daemon.url, token: daemon.token, project: PROJECT });
  await openFixture();
  await mount();
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "#page-button", "First fake draft");
  await draft(page, "#page-text", "Second fake draft");
  await draft(page, "#page-heading", "Third fake draft");

  await page.reload();
  await page.waitForFunction(() => window.fixture !== undefined);
  await page.evaluate(() => document.querySelector("#page-text")!.remove());
  await mount();
  await openPanel(page, "drafts");
  const rows = inBar(page, ".draft");
  await expect(rows.locator(".draft-text")).toHaveText(["First fake draft", "Second fake draft", "Third fake draft"]);
  await expect(rows.nth(0).locator("[data-role=draft-missing]")).toBeHidden();
  await expect(rows.nth(1).locator("[data-role=draft-missing]")).toHaveText("Element not found on this page");
  await expect(rows.nth(1).locator("[data-role=draft-missing]")).toBeVisible();
  await expect(inBar(page, "[data-role=draft-pin]")).toHaveCount(2);

  await rows.nth(2).locator("[data-role=draft-remove]").click();
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(2);
  expect(daemon.posts.map((post) => post.draft.text)).toEqual(["First fake draft", "Second fake draft"]);
  for (const post of daemon.posts) {
    expect(post.draft.screenshotUnavailableReason).toBe("restored after a page reload");
    expect(post.screenshot).toBeNull();
  }
  await expect(rows).toHaveCount(0);

  await page.reload();
  await page.waitForFunction(() => window.fixture !== undefined);
  await mount();
  await openPanel(page, "drafts");
  await expect(inBar(page, "[data-role=drafts-empty]")).toBeVisible();
});

test("two tabs that each add a draft while another holds the lock store both once it lets go", async ({ page, context, openFixture, fixtureServer }) => {
  const other = await context.newPage();
  const holder = await context.newPage();
  await openFixture();
  for (const each of [other, holder]) {
    await each.goto(fixtureServer.origin);
    await each.waitForFunction(() => window.fixture !== undefined);
  }
  await mountBar(page, { project: PROJECT });
  await mountBar(other, { project: PROJECT });
  // Granted after the turns in which both bars restored their drafts.
  await holder.evaluate(() => new Promise<void>((granted) => {
    void navigator.locks.request("iterbar:drafts", () => new Promise<void>((free) => {
      window.addEventListener("fake-release", () => free(), { once: true });
      granted();
    }));
  }));
  for (const [each, text] of [[page, "Fake draft of tab one"], [other, "Fake draft of tab two"]] as const) {
    await each.bringToFront();
    await inBar(each, "[data-role=comment]").click();
    await draft(each, "#page-button", text);
  }
  const storedTexts = () => holder.evaluate((key) =>
    (JSON.parse(localStorage.getItem(key) ?? "[]") as { text: string }[]).map(({ text }) => text).sort((a, b) => (a < b ? -1 : Number(a > b))), `iterbar:drafts:${PROJECT}`);
  expect(await storedTexts()).toEqual([]);
  await holder.evaluate(() => window.dispatchEvent(new Event("fake-release")));
  await expect.poll(storedTexts).toEqual(["Fake draft of tab one", "Fake draft of tab two"]);
});
