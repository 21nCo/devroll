import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { APPS, startVite } from "./support/apps.js";

const bar = (page: Page, selector: string) => page.locator("iterbar-bar").locator(selector);

test("an edit that needs a full reload waits for the user while a comment is open", async ({ page }) => {
  const app = APPS[0]!;
  const file = join(app.directory, "index.html");
  const original = await readFile(file, "utf8");
  const dev = await startVite(app, "dev");
  try {
    await page.goto(`${dev.origin}/`);
    await expect(bar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 20_000 });
    const chip = bar(page, "[data-role=update-ready]");
    const box = bar(page, "[data-role=composer-text]");
    await expect(chip).toBeHidden();
    await page.keyboard.press("c");
    await page.locator("#hero").click();
    await box.fill("Example comment open during an edit");
    // Gone once the page reloads.
    await page.evaluate(() => document.documentElement.setAttribute("data-before-edit", ""));

    await writeFile(file, original.replace("</head>", '<meta name="example-edit" content="1" /></head>'));
    await expect(chip).toBeVisible();
    await expect(chip).toHaveText("Update ready, reload");
    await expect(box).toHaveValue("Example comment open during an edit");
    await expect(page.locator("html[data-before-edit]")).toHaveCount(1);
    await expect(page.locator("meta[name=example-edit]")).toHaveCount(0);

    await chip.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("meta[name=example-edit]")).toHaveCount(1);
    await expect(page.locator("html[data-before-edit]")).toHaveCount(0);
    await expect(box).toHaveValue("Example comment open during an edit");
    await expect(chip).toBeHidden();
  } finally {
    await dev.stop();
    await writeFile(file, original);
  }
});
