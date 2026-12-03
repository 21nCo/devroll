import { expect, inBar, openPanel, test } from "./support/fixtures.js";

test("an empty mount shortcut leaves C to the page and retains the toolbar shortcuts", async ({ page, openFixture }) => {
  await openFixture();
  await page.evaluate(() => {
    const bar = window.fixture.mountIterbarBar({ commentShortcut: "", evidence: false });
    document.addEventListener("keydown", (event) => {
      if (event.key === "c" && !event.defaultPrevented) document.body.dataset.pageShortcut = "handled";
    });
    bar.expanded = true;
  });
  const button = inBar(page, "[data-role=comment]");
  const tooltip = inBar(page, "[data-role=tooltip]");
  await page.keyboard.press("c");
  await expect(page.locator("body")).toHaveAttribute("data-page-shortcut", "handled");
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect(button).not.toHaveAttribute("aria-keyshortcuts", /.*/);
  await button.hover();
  await expect(tooltip).toBeVisible();
  await expect(tooltip.locator("kbd")).toHaveCount(0);

  await page.keyboard.press("Alt+Shift+KeyI");
  await expect(button).toBeHidden();
  await page.keyboard.press("Control+Period");
  await expect(button).toBeVisible();
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await openPanel(page, "settings");
  const shortcutSetting = inBar(page, "[data-role=settings-shortcuts]").locator("..");
  await expect(shortcutSetting).toContainText("Ctrl/Cmd+. shows or hides the toolbar.");
  await page.evaluate(() => { document.querySelector("iterbar-bar")!.commentShortcut = "m"; });
  await expect(shortcutSetting).toContainText("M for comment mode");
});

test("a custom comment shortcut updates the Comment tooltip and leaves text entry alone", async ({ page, openFixture }) => {
  await openFixture();
  await page.evaluate(() => {
    window.fixture.mountIterbarBar({ commentShortcut: "m", evidence: false }).expanded = true;
    document.querySelector("main")!.insertAdjacentHTML("beforeend", '<input aria-label="Page input">');
  });
  const button = inBar(page, "[data-role=comment]");
  const key = inBar(page, "[data-role=tooltip] kbd");
  await button.hover();
  await expect(key).toBeVisible();
  await expect(key).toHaveText("M");
  await expect(button).toHaveAttribute("aria-keyshortcuts", "M");

  await page.keyboard.press("c");
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("m");
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Shift+KeyM");
  await expect(button).toHaveAttribute("aria-pressed", "false");
  const input = page.getByRole("textbox", { name: "Page input" });
  await input.focus();
  await page.keyboard.press("m");
  await expect(input).toHaveValue("m");
  await expect(button).toHaveAttribute("aria-pressed", "false");
});

test("changing or removing the comment-shortcut attribute updates the open tooltip", async ({ page, openFixture }) => {
  await openFixture();
  await page.evaluate(() => {
    const bar = document.createElement("iterbar-bar");
    bar.setAttribute("comment-shortcut", "m");
    document.body.append(bar);
    window.fixture.mountIterbarBar({ evidence: false }).expanded = true;
  });
  const bar = page.locator("iterbar-bar");
  const button = inBar(page, "[data-role=comment]");
  const key = inBar(page, "[data-role=tooltip] kbd");
  await button.hover();
  await expect(key).toBeVisible();
  await expect(key).toHaveText("M");
  await page.evaluate(() => { document.querySelector("iterbar-bar")!.commentShortcut = "n"; });
  await expect(key).toHaveText("N");
  await expect(button).toHaveAttribute("aria-keyshortcuts", "N");
  await page.evaluate(() => {
    document.querySelector("iterbar-bar")!.commentShortcut = "ς";
    window.dispatchEvent(new Event("keydown"));
  });
  await expect(key).toHaveText("Σ");
  await expect(button).toHaveAttribute("aria-keyshortcuts", "Σ");
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Σ" }));
  });
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await bar.evaluate((element) => element.removeAttribute("comment-shortcut"));
  await expect(key).toHaveText("C");
  await page.keyboard.press("c");
  await expect(button).toHaveAttribute("aria-pressed", "true");
});
