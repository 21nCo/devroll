import { expect, test, type Page } from "@playwright/test";
import { APPS, startVite } from "./support/apps.js";

const bar = (page: Page, selector: string) => page.locator("iterbar-bar").locator(selector);

// The vite-react example registers dev controls in vite dev, and its vite.config.ts adds a preset and a shortcut.
const app = APPS.find((entry) => entry.name === "vite-react")!;

test("in vite dev the Dev button opens the sheet, which runs a preset and closes with the shortcut", async ({ page }) => {
  const dev = await startVite(app, "dev");
  try {
    await page.goto(`${dev.origin}/`);
    await expect(page.locator("#session-plan")).toHaveText("Starter");

    // The Dev button shows once the page's controls register; the toolbar expands from its logo.
    const devButton = bar(page, "[data-role=dev-toggle]");
    await expect(devButton).toBeAttached();
    await expect(devButton).not.toHaveAttribute("hidden");
    if (!(await devButton.isVisible())) await bar(page, "[data-role=logo]").click();
    await expect(devButton).toBeVisible();
    await devButton.click();
    const sheet = bar(page, "[data-section=dev]");
    await expect(sheet).toBeVisible();
    await expect(sheet.locator("[data-role=dev-group]")).toHaveText([/^Session/, /^Network/]);
    await expect(sheet.locator("[data-control='network.offline']")).toContainText("Offline mode (mock)");

    await sheet.locator("[data-role=preset]", { hasText: "Team plan, offline" }).click();
    await expect(sheet.locator("[data-role=preset-status]")).toHaveText("Team plan, offline: ran 2 steps.");
    await expect(page.locator("#session-plan")).toHaveText("Team");
    await expect(page.locator("#session-offline")).toBeVisible();
    await expect(sheet.locator("[data-control='session.plan'] select")).toHaveValue("team");
    await expect(sheet.locator("[data-control='network.offline'] input")).toBeChecked();
    await expect(sheet.locator("[data-control='session.summary'] output")).toHaveText('{"plan":"team","offline":true}');

    // A control run from the sheet changes the page too.
    await sheet.locator("[data-control='network.offline'] input").click();
    await expect(page.locator("#session-offline")).toHaveCount(0);

    // The config's shortcut (Mod+Shift+D) closes the sheet, and focus goes back to the Dev button.
    await page.keyboard.press("ControlOrMeta+Shift+KeyD");
    await expect(sheet).toBeHidden();
    await expect(devButton).toBeFocused();
    await page.keyboard.press("ControlOrMeta+Shift+KeyD");
    await expect(sheet).toBeVisible();
  } finally {
    await dev.stop();
  }
});
