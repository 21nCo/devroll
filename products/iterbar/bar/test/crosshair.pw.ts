import type { Locator } from "@playwright/test";
import { expect, inBar, mountBar, test } from "./support/fixtures.js";

function cursor(control: Locator): Promise<string> {
  return control.evaluate((element) => getComputedStyle(element).cursor);
}

test("page controls use the picking crosshair until Escape or bar removal", async ({ page, openFixture }) => {
  await openFixture();
  await mountBar(page);
  await page.addStyleTag({ content: "#page-button { cursor: pointer; } #page-text { cursor: text; }" });
  const button = page.locator("#page-button");
  const text = page.locator("#page-text");
  const comment = inBar(page, "[data-role=comment]");
  expect(await cursor(button)).toBe("pointer");
  expect(await cursor(text)).toBe("text");

  await comment.click();
  expect(await cursor(button)).toBe("crosshair");
  expect(await cursor(text)).toBe("crosshair");
  await page.keyboard.press("Escape");
  expect(await cursor(button)).toBe("pointer");
  expect(await cursor(text)).toBe("text");

  await comment.click();
  // A cursor declared by the page during picking should take effect as soon as the bar disconnects.
  await text.evaluate((element) => { element.style.cursor = "help"; });
  expect(await cursor(button)).toBe("crosshair");
  expect(await cursor(text)).toBe("crosshair");
  await page.locator("iterbar-bar").evaluate((bar) => bar.remove());
  expect(await cursor(button)).toBe("pointer");
  expect(await cursor(text)).toBe("help");
});

test("the crosshair still works with a strict style policy and an important page cursor", async ({ page, openFixture }) => {
  await page.route("**/strict-style", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "content-security-policy": "style-src 'self'" },
    });
  });
  await openFixture("/strict-style");
  await mountBar(page);
  const root = page.locator("html");
  const button = page.locator("#page-button");
  await root.evaluate((element) => { element.style.setProperty("cursor", "wait", "important"); });
  await button.evaluate((element) => { element.style.cursor = "pointer"; });
  expect(await cursor(root)).toBe("wait");
  expect(await cursor(button)).toBe("pointer");

  await inBar(page, "[data-role=comment]").click();
  expect(await cursor(root)).toBe("crosshair");
  expect(await cursor(button)).toBe("crosshair");
  await page.keyboard.press("Escape");
  expect(await cursor(root)).toBe("wait");
  expect(await root.evaluate((element) => element.style.getPropertyPriority("cursor"))).toBe("important");
  expect(await cursor(button)).toBe("pointer");
});

test("disconnecting one picking bar leaves another bar's crosshair active", async ({ page, openFixture }) => {
  await openFixture();
  await mountBar(page);
  await page.addStyleTag({ content: "#page-button { cursor: pointer; }" });
  const button = page.locator("#page-button");
  await page.evaluate(() => {
    const first = window.fixture.mountIterbarBar();
    const second = document.createElement("iterbar-bar");
    second.evidence = false;
    first.commentMode = true;
    second.commentMode = true;
    document.body.append(second);
  });
  const bars = page.locator("iterbar-bar");
  await expect(bars).toHaveCount(2);
  expect(await cursor(button)).toBe("crosshair");
  await bars.first().evaluate((bar) => bar.remove());
  expect(await cursor(button)).toBe("crosshair");
  await bars.first().evaluate((bar) => bar.remove());
  expect(await cursor(button)).toBe("pointer");
});
