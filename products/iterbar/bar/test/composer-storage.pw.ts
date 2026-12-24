import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { Page } from "@playwright/test";
import { fakeDaemon, type FakeDaemon } from "./support/fake-daemon.js";
import { expect, inBar, mountBar, test } from "./support/fixtures.js";

// Where the composer's comment is kept: in the tab, so a copy of the tab has its own, and a frame in it keeps none.

test.use({ actionTimeout: 8000 });

const PROJECT = "/fake/project";
const text = (page: Page) => inBar(page, "[data-role=composer-text]");

async function mount(page: Page, origin: string): Promise<FakeDaemon> {
  await page.waitForFunction(() => window.fixture !== undefined);
  const daemon = await fakeDaemon(page, origin);
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.token, project: PROJECT });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  return daemon;
}

async function write(page: Page, value: string): Promise<void> {
  const comment = inBar(page, "[data-role=comment]");
  // Comment mode stays on after a draft.
  if ((await comment.getAttribute("aria-pressed")) !== "true") await comment.click();
  await page.locator("#page-button").click();
  await text(page).fill(value);
}

test("a copy of the tab starts with the comment, and neither tab changes or sends the other's", async ({ page, openFixture, fixtureServer }) => {
  await openFixture();
  const first = await mount(page, fixtureServer.origin);
  await write(page, "Fake comment");
  const [copy] = await Promise.all([page.waitForEvent("popup"), page.evaluate(() => void window.open(location.href))]);
  const second = await mount(copy, fixtureServer.origin);
  await expect(text(copy)).toHaveValue("Fake comment");

  await text(copy).fill("Typed in the copy");
  await expect(text(page)).toHaveValue("Fake comment");
  await inBar(page, "[data-role=composer-send]").click();
  await expect(inBar(page, "[data-section=composer]")).toBeHidden();
  expect(first.posts.map((post) => post.draft.text)).toEqual(["Fake comment"]);
  expect(second.posts).toEqual([]);

  for (const [tab, value] of [[copy, "Typed in the copy"], [page, null]] as const) {
    await tab.reload();
    await mount(tab, fixtureServer.origin);
    if (value === null) await expect(inBar(tab, "[data-section=composer]")).toBeHidden();
    else await expect(text(tab)).toHaveValue(value);
  }
  await inBar(copy, "[data-role=composer-send]").click();
  await expect(inBar(copy, "[data-section=composer]")).toBeHidden();
  await copy.close();
});

test("a frame of the same app stores and restores no comment, and leaves the page's alone", async ({ page, openFixture }) => {
  await openFixture();
  await mountBar(page, { project: PROJECT });
  const load = async () => {
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.src = "/framed";
      frame.style.cssText = "width: 900px; height: 600px";
      document.body.append(frame);
    });
    await expect.poll(() => page.frame({ url: /framed/u })?.evaluate(() => window.fixture !== undefined).catch(() => false)).toBe(true);
    const frame = page.frame({ url: /framed/u })!;
    await frame.evaluate((project) => void (window.fixture.mountIterbarBar({ project }).commentMode = true), PROJECT);
    return frame;
  };
  const frame = await load();
  const box = frame.locator("iterbar-bar [data-role=composer-text]");
  await expect(box).toBeHidden();
  await frame.locator("#page-text").click();
  await box.fill("In the frame");
  await write(page, "In the page");

  await page.reload();
  await page.waitForFunction(() => window.fixture !== undefined);
  await mountBar(page, { project: PROJECT });
  await expect(text(page)).toHaveValue("In the page");
  await expect((await load()).locator("iterbar-bar [data-section=composer]")).toBeHidden();
});

for (const state of ["full", "blocked"] as const) {
  test(`the text stays on the screen when storage is ${state}`, async ({ page, openFixture, fixtureServer }) => {
    if (state === "blocked") {
      await page.addInitScript(() => {
        for (const name of ["localStorage", "sessionStorage"]) {
          Object.defineProperty(window, name, { get: () => { throw new DOMException("Blocked", "SecurityError"); } });
        }
      });
    }
    await openFixture();
    if (state === "full") {
      await page.evaluate(() => {
        for (const area of [localStorage, sessionStorage]) {
          for (let size = 4_000_000; size >= 1; size = Math.floor(size / 2)) {
            try {
              for (let i = 0; ; i += 1) area.setItem(`fill-${size}-${i}`, "x".repeat(size));
            } catch {
              // Full for this size.
            }
          }
        }
      });
    }
    const daemon = await mount(page, fixtureServer.origin);
    await write(page, "Typed without room");
    await text(page).press("End");
    await page.keyboard.type(", and on");
    await expect(text(page)).toHaveValue("Typed without room, and on");
    await inBar(page, "[data-role=composer-draft]").click();
    await expect(inBar(page, ".draft-text")).toHaveText("Typed without room, and on");
    await write(page, "Sent without room");
    await inBar(page, "[data-role=composer-send]").click();
    await expect(inBar(page, "[data-section=composer]")).toBeHidden();
    expect(daemon.posts.map((post) => post.draft.text)).toEqual(["Sent without room"]);
  });
}

test("a comment on a file page, which is never stored, stays after a project change and Back", async ({ page, fixtureServer }, testInfo) => {
  const file = testInfo.outputPath("page.html");
  const script = await (await fetch(`${fixtureServer.origin}/fixture.js`)).text();
  await writeFile(file, '<!doctype html><meta charset="utf-8"><title>Fake file page</title><button id="page-button">Page button</button>');
  await page.goto(pathToFileURL(file).href);
  await page.addScriptTag({ content: script, type: "module" });
  await page.waitForFunction(() => window.fixture !== undefined);
  await mountBar(page, { project: PROJECT });
  await write(page, "Typed on a file page");
  await page.evaluate(() => {
    document.querySelector<HTMLElement & { project: string }>("iterbar-bar")!.project = "/fake/other";
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await expect(text(page)).toBeVisible();
  await expect(text(page)).toHaveValue("Typed on a file page");
});
