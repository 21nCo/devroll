import type { Page } from "@playwright/test";
import { SCHEMA_VERSION } from "@iterbar/core";
import { fakeDaemon, type FakeDaemon } from "./support/fake-daemon.js";
import { expect, inBar, mountBar, test } from "./support/fixtures.js";

// The "Update coming" notice in the expanded toolbar: a row above the controls that never changes their width or labels.

const SHORT = "switching branches, back in about a minute";
const LONG = "Switching to the example branch, then installing packages and running the example migration. The page will reload twice, so please hold new comments until it is back.";

const notice = (page: Page) => inBar(page, "[data-role=update-coming]");
const labels = (page: Page) => inBar(page, ".toolbar .tool-label");

function announce(daemon: FakeDaemon, note: string | null): void {
  daemon.send({
    schemaVersion: SCHEMA_VERSION,
    type: "update.announced",
    announcement: note === null ? null : { note, announcedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() },
  });
}

for (const [place, key] of [["in the middle", null], ["at the right end", "End"]] as const) {
  test(`keeps the expanded toolbar's labels and width with a short and a long note, ${place}`, async ({ page, openFixture, fixtureServer }) => {
    await page.setViewportSize({ width: 1200, height: 700 });
    const daemon = await fakeDaemon(page, fixtureServer.origin);
    await openFixture();
    await page.evaluate(() => {
      window.fixture.getDevControlsRegistry().register({ id: "example", label: "Example", kind: "action" }, () => {});
    });
    await mountBar(page, { daemonUrl: daemon.url, token: daemon.token });
    await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
    await expect(inBar(page, "[data-role=dev-toggle]")).toBeVisible();
    if (key) {
      await inBar(page, "[data-role=logo]").focus();
      await page.keyboard.press(key);
    }
    const names = await labels(page).allInnerTexts();
    expect(names).toEqual(["Inbox", "Variants", "Dev"]);
    const plain = (await inBar(page, ".toolbar").boundingBox())!;
    const logo = (await inBar(page, "[data-role=logo]").boundingBox())!;

    for (const note of [SHORT, LONG]) {
      announce(daemon, note);
      await expect(notice(page)).toHaveText(`Update coming: ${note}`);
      for (const label of await labels(page).all()) await expect(label).toBeVisible();
      expect(await labels(page).allInnerTexts()).toEqual(names);
      const toolbar = (await inBar(page, ".toolbar").boundingBox())!;
      expect(toolbar.width).toBeCloseTo(plain.width, 0);
      expect(toolbar.x).toBeCloseTo(plain.x, 0);
      expect((await inBar(page, "[data-role=logo]").boundingBox())!).toEqual(logo);
      // The notice fills the row above the controls: nothing is left empty beside it, and nothing sticks out.
      const row = (await notice(page).boundingBox())!;
      expect(row.x - toolbar.x).toBeCloseTo(6, 0);
      expect(toolbar.x + toolbar.width - (row.x + row.width)).toBeCloseTo(6, 0);
      expect(row.y + row.height).toBeLessThanOrEqual(logo.y);
      expect(await notice(page).evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    }
    announce(daemon, null);
    await expect(notice(page)).toHaveCount(0);
    expect((await inBar(page, ".toolbar").boundingBox())!).toEqual(plain);
  });
}
