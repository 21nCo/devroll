import { expect, inBar, mountBar, test } from "./support/fixtures.js";

for (const constrained of [false, true]) {
  const mode = constrained ? "scrolls above the agent panel" : "temporarily hides the agent panel";
  test(`at 280×420 the composer ${mode}`, async ({ page, openFixture }) => {
    await page.setViewportSize({ width: 280, height: 420 });
    await openFixture();
    await page.evaluate(() => {
      localStorage.setItem(window.fixture.BAR_STATE_STORAGE_KEY, JSON.stringify({ screenshots: false }));
    });
    await mountBar(page);
    await inBar(page, "[data-role=comment]").click();
    await page.locator("#page-button").click();

    const composer = inBar(page, "[data-section=composer]");
    const text = inBar(page, "[data-role=composer-text]");
    const help = inBar(page, "[data-role=help-toggle]");
    const panel = inBar(page, "[data-role=panel]");
    const close = inBar(page, "[data-role=panel-close]");
    const comment = "Keep this comment when opening agent setup.";
    await text.fill(comment);
    if (constrained) {
      // Give the sheet some room above it at the same viewport, and make the comment taller than that room.
      await panel.evaluate((element) => { element.style.top = "172px"; });
      await text.evaluate((element) => { element.style.height = "180px"; });
    }
    await help.click();
    await expect(composer).toBeVisible();
    await expect(text).toHaveValue(comment);

    if (constrained) {
      await expect(panel).toBeVisible();
      await expect.poll(async () => {
        const box = await composer.boundingBox();
        const sheet = await panel.boundingBox();
        return box && sheet ? box.y + box.height - sheet.y : Infinity;
      }).toBeLessThan(0);
      await expect.poll(() => composer.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
      await close.click();
      await expect(panel).toBeHidden();
      await expect(text).toHaveValue(comment);
      return;
    }

    await expect(panel).toBeHidden();
    await expect(help).toHaveAttribute("aria-expanded", "false");
    await help.click();
    await expect(panel).toBeHidden();
    await page.setViewportSize({ width: 1000, height: 700 });
    await expect(panel).toBeVisible();
    await expect(help).toHaveAttribute("aria-expanded", "true");
    await expect(text).toHaveValue(comment);
    await page.setViewportSize({ width: 280, height: 420 });
    await expect(panel).toBeHidden();
    await inBar(page, "[data-role=composer-draft]").click();
    await expect(composer).toBeHidden();
    await expect(panel).toBeVisible();
    await expect(help).toHaveAttribute("aria-expanded", "true");
    await expect(panel).toHaveAttribute("data-panel", "agent");
    await close.click();
    await inBar(page, "[data-role=inbox-toggle]").click();
    await inBar(page, "[data-role=drafts-tab]").click();
    await expect(panel.getByText(comment, { exact: true })).toBeVisible();
  });
}
