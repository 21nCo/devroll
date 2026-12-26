import { SCHEMA_VERSION } from "@iterbar/core";
import { fakeDaemon } from "./support/fake-daemon.js";
import { expect, PRICING, test } from "./support/fixtures.js";

const NOTE = "Working through the dependency updates now. The preview will reload twice, then the new version will be ready. Please save any feedback and wait for the update to finish before starting a new review.";

test("keeps the toolbar in a short embedded preview while the full announcement can be scrolled", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await page.locator("main").evaluate((main) => {
    const preview = document.createElement("iframe");
    preview.src = "/preview";
    preview.width = "300";
    preview.height = "150";
    main.append(preview);
  });
  const preview = page.frameLocator("iframe");
  await expect(preview.locator("#page-heading")).toBeVisible();
  await preview.locator("html").evaluate(async (_element, { config, slot }) => {
    await new Promise<void>((resolve) => {
      if (window.fixture) resolve();
      else window.addEventListener("load", () => resolve(), { once: true });
    });
    window.fixture.getVariantsRegistry().register(slot);
    window.fixture.mountIterbarBar(config);
  }, { config: { daemonUrl: daemon.url, token: daemon.token }, slot: PRICING });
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

  await page.locator("iframe").evaluate((frame) => frame.setAttribute("height", "100"));
  await expect(toolbar).toBeInViewport({ ratio: 1 });
  await expect(notice).toHaveAttribute("tabindex", "0");
  await expect.poll(() => notice.evaluate((element) => element.clientHeight)).toBeGreaterThanOrEqual(19);
  await notice.press("End");
  await expect.poll(() => notice.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeLessThanOrEqual(1);

  await page.locator("iframe").evaluate((frame) => frame.setAttribute("height", "150"));
  await preview.locator("[data-role=variants-toggle]").click();
  const variant = preview.locator("[data-variant=v2]");
  await variant.click();
  await expect(variant).toHaveAttribute("aria-pressed", "true");
  await expect(toolbar).toBeInViewport({ ratio: 1 });
  await expect(notice).toBeInViewport({ ratio: 1 });
});
