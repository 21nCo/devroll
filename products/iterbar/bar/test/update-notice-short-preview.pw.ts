import { SCHEMA_VERSION } from "@iterbar/core";
import { fakeDaemon } from "./support/fake-daemon.js";
import { expect, test } from "./support/fixtures.js";

const NOTE = "Working through the dependency updates now. The preview will reload twice, then the new version will be ready. Please save any feedback and wait for the update to finish before starting a new review.";

test("keeps the toolbar in a short embedded preview while the full announcement can be scrolled", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await page.locator("main").evaluate((main) => {
    const preview = document.createElement("iframe");
    preview.src = "/preview";
    main.append(preview);
  });
  const preview = page.frameLocator("iframe");
  await expect(preview.locator("#page-heading")).toBeVisible();
  await preview.locator("html").evaluate(async (_element, config) => {
    await new Promise<void>((resolve) => {
      if (window.fixture) resolve();
      else window.addEventListener("load", () => resolve(), { once: true });
    });
    window.fixture.mountIterbarBar(config);
  }, { daemonUrl: daemon.url, token: daemon.token });
  await expect(preview.locator("[data-role=status]")).toHaveText("Connected");
  daemon.send({
    schemaVersion: SCHEMA_VERSION,
    type: "update.announced",
    announcement: { note: NOTE, announcedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() },
  });

  const notice = preview.locator("[data-role=update-coming]");
  const toolbar = preview.locator(".toolbar");
  await expect(notice).toHaveText(`Update coming: ${NOTE}`);
  await expect(toolbar).toBeInViewport({ ratio: 1 });
  await expect(notice).toHaveAttribute("tabindex", "0");
  await notice.focus();
  await notice.press("End");
  await expect.poll(() => notice.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeLessThanOrEqual(1);

  await preview.locator("[data-role=logo]").click();
  await expect(preview.locator("[data-role=inbox-toggle]")).toBeInViewport({ ratio: 1 });
  await expect(toolbar).toBeInViewport({ ratio: 1 });
});
