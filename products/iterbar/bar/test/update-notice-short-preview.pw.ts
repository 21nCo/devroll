import { SCHEMA_VERSION } from "@iterbar/core";
import { comment, fakeDaemon } from "./support/fake-daemon.js";
import { expect, inBar, mountBar, openPanel, PRICING, test } from "./support/fixtures.js";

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

// `room`: the least of the list that shows without scrolling the panel. At 300×320 the list has little more without a
// notice, and at 300×180 it has none.
for (const { width, height, room } of [
  { width: 280, height: 420, room: 60 },
  { width: 300, height: 320, room: 36 },
  { width: 300, height: 180, room: 0 },
]) {
  test(`keeps the inbox's threads within reach at ${width}×${height} while a long announcement shows`, async ({ page, openFixture, fixtureServer }) => {
    await page.setViewportSize({ width, height });
    const daemon = await fakeDaemon(page, fixtureServer.origin, Array.from({ length: 6 }, (_, index) => comment(`Thread ${index}`)));
    await openFixture();
    await mountBar(page, { daemonUrl: daemon.url, token: daemon.token });
    await openPanel(page, "inbox");
    await expect(inBar(page, ".thread")).toHaveCount(6);
    daemon.send({
      schemaVersion: SCHEMA_VERSION,
      type: "update.announced",
      announcement: { note: NOTE, announcedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() },
    });
    const notice = inBar(page, "[data-role=update-coming]");
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(inBar(page, ".toolbar")).toBeInViewport({ ratio: 1 });

    // How much of the list shows inside the panel's body.
    const listRoom = () => inBar(page, "[data-role=threads-scroller]").evaluate((list) => {
      const body = list.closest(".panel-body")!.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      return Math.min(bounds.bottom, body.bottom) - Math.max(bounds.top, body.top);
    });
    if (room > 0) {
      await expect.poll(listRoom).toBeGreaterThanOrEqual(room);
      await expect(inBar(page, "[data-role=bulk]")).toBeInViewport({ ratio: 1 });
    }
    // The wheel reaches the last thread (a click alone would also scroll what a reader cannot).
    const last = inBar(page, ".thread summary").last();
    const body = (await inBar(page, ".panel-body").boundingBox())!;
    await page.mouse.move(body.x + body.width / 2, body.y + body.height - 8);
    await expect(async () => {
      await page.mouse.wheel(0, 120);
      await expect(last).toBeInViewport({ ratio: 0.2, timeout: 200 });
    }).toPass({ timeout: 10_000 });
    await last.click();
    await expect(inBar(page, ".thread details").last()).toHaveAttribute("open", "");
    await expect(notice).toBeInViewport({ ratio: 1 });
  });
}
