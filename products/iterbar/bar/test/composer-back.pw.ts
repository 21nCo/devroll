import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { expect, inBar, mountBar, PAGE_HTML, test } from "./support/fixtures.js";

// Playwright turns the back/forward cache off, and its default headless shell has none: this needs the full Chromium.
// The options force their own browser, so this test has its own file.
test.use({ channel: "chromium", launchOptions: { ignoreDefaultArgs: ["--disable-back-forward-cache"] }, actionTimeout: 8000 });

const PROJECT = "/fake/project";

test("a page that Back brings out of the browser's memory shows the comment as a later page left it", async ({ page, fixtureServer }) => {
  // The fixture's pages without `no-store`, which keeps a page out of that memory.
  const script = await (await fetch(`${fixtureServer.origin}/fixture.js`)).text();
  const server = createServer((request, response) => {
    const isScript = request.url === "/fixture.js";
    response.writeHead(200, { "content-type": isScript ? "text/javascript" : "text/html; charset=utf-8" }).end(isScript ? script : PAGE_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open = async (tab: Page, path: string) => {
    await tab.evaluate((url) => void location.assign(url), `${origin}${path}`);
    await tab.waitForURL(`${origin}${path}`);
    await tab.waitForFunction(() => window.fixture !== undefined);
    await tab.evaluate(() => addEventListener("pageshow", (event) => (document.title = `persisted ${event.persisted}`)));
    await mountBar(tab, { project: PROJECT });
  };
  const text = inBar(page, "[data-role=composer-text]");
  try {
    await open(page, "/first");
    await inBar(page, "[data-role=comment]").click();
    await page.locator("#page-button").click();
    await text.fill("Typed first");
    await open(page, "/later");
    await expect(text).toHaveValue("Typed first");
    await text.fill("Typed later");

    await page.evaluate(() => history.back());
    await expect(page).toHaveURL(`${origin}/first`);
    await expect(page).toHaveTitle("persisted true");
    await expect(text).toHaveValue("Typed later");
    await inBar(page, "[data-role=composer-cancel]").click();

    await page.evaluate(() => history.forward());
    await expect(page).toHaveURL(`${origin}/later`);
    await expect(page).toHaveTitle("persisted true");
    await expect(inBar(page, "[data-section=composer]")).toBeHidden();
  } finally {
    await new Promise((resolve) => server.close(resolve).closeAllConnections());
  }
});
