import type { Frame, Page } from "@playwright/test";
import { SCHEMA_VERSION, type Announcement } from "@iterbar/core";
import { fakeDaemon } from "./support/fake-daemon.js";
import { expect, test } from "./support/fixtures.js";

const NOTE = "Update coming: switching branches";
const notice = (preview: Page | Frame) => preview.locator("iterbar-bar [data-role=update-coming]");

function activeAnnouncement(): Announcement {
  return {
    note: "switching branches",
    announcedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

async function mockAnnouncement(page: Page, origin: string, announcement: Announcement) {
  const daemon = await fakeDaemon(page, origin);
  const headers = { "access-control-allow-origin": origin, "access-control-allow-headers": "authorization" };
  await page.route(`${daemon.url}/announcement`, (route) => route.request().method() === "OPTIONS"
    ? route.fulfill({ status: 204, headers })
    : route.fulfill({ headers, json: { schemaVersion: SCHEMA_VERSION, announcement } }));
  return { daemonUrl: daemon.url, token: daemon.token };
}

async function mount(preview: Page | Frame, config: { daemonUrl: string; token: string }): Promise<void> {
  await preview.waitForFunction(() => window.fixture !== undefined);
  // Once the initial announcement read finishes, the bar handles it before this marker becomes visible to Playwright.
  await preview.evaluate((options) => {
    const fetchFromPage = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetchFromPage(...args);
      if (args[0] === `${options.daemonUrl}/announcement`) {
        const json = response.json.bind(response);
        response.json = async () => {
          const body: unknown = await json();
          setTimeout(() => { document.documentElement.dataset.announcementRead = "true"; }, 0);
          return body;
        };
      }
      return response;
    };
    window.fixture.mountIterbarBar(options);
  }, config);
  await expect(preview.locator("html")).toHaveAttribute("data-announcement-read", "true");
}

test("reloading one preview frame dismisses its notice while a second frame shows the active notice", async ({ page, openFixture, fixtureServer }) => {
  await openFixture();
  const config = await mockAnnouncement(page, fixtureServer.origin, activeAnnouncement());
  const addFrame = async (name: string) => {
    const [frame] = await Promise.all([
      page.waitForEvent("framenavigated", (entry) => entry.name() === name && entry.url() === `${fixtureServer.origin}/preview`),
      page.evaluate((frameName) => {
        const element = document.createElement("iframe");
        element.name = frameName;
        element.src = "/preview";
        document.body.append(element);
      }, name),
    ]);
    return frame;
  };
  const first = await addFrame("first");
  await mount(first, config);
  await expect(notice(first)).toHaveText(NOTE);

  await Promise.all([first.waitForNavigation(), first.evaluate(() => location.reload())]);
  await mount(first, config);
  await expect(notice(first)).toHaveCount(0);

  const second = await addFrame("second");
  await mount(second, config);
  await expect(notice(second)).toHaveText(NOTE);
});

test("a new tab with an opener shows the active notice and dismisses it on reload", async ({ page, openFixture, fixtureServer }) => {
  await openFixture();
  const announcement = activeAnnouncement();
  await mount(page, await mockAnnouncement(page, fixtureServer.origin, announcement));
  await expect(notice(page)).toHaveText(NOTE);

  const [popup] = await Promise.all([page.waitForEvent("popup"), page.evaluate(() => void window.open(location.href))]);
  const config = await mockAnnouncement(popup, fixtureServer.origin, announcement);
  await mount(popup, config);
  await expect(notice(popup)).toHaveText(NOTE);

  await popup.reload();
  await mount(popup, config);
  await expect(notice(popup)).toHaveCount(0);
  await expect(notice(page)).toHaveText(NOTE);
});
