import type { Page } from "@playwright/test";
import { SCHEMA_VERSION } from "@iterbar/core";
import { comment, fakeDaemon, fakeStore, type FakeDaemon } from "./support/fake-daemon.js";
import { expect, inBar, mountBar, openPanel, test } from "./support/fixtures.js";

// The draft tray (several picks sent as one batch), readable target labels, the inbox layout and a screenshot of an
// element whose icon is a <use> of a sprite id with a colon.

const PAGE_HTML = `
<svg style="display: none" aria-hidden="true">
  <symbol id="ph:sparkle-light" viewBox="0 0 16 16"><path d="M8 1l2 5 5 2-5 2-2 5-2-5-5-2 5-2z" fill="rgb(0, 0, 255)"/></symbol>
</svg>
<section class="row" style="display: flex; gap: 48px; align-items: flex-start">
  <button type="button" data-testid="suggest" data-iterbar-src="src/components/AskBox.svelte:45:14"
    style="display: inline-flex; gap: 4px; align-items: center; font: 14px sans-serif">
    <svg width="16" height="16"><use href="#ph:sparkle-light"/></svg>Suggestions</button>
  <div data-testid="card" class="text-[12px] card" data-iterbar-src="src/components/home/FreshStart.svelte:70:7">Fresh start card</div>
  <img data-testid="logo" alt="Company logo" width="20" height="20" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
</section>`;

async function open(page: Page, openFixture: (path?: string) => Promise<void>, daemonUrl: string, token: string): Promise<void> {
  await openFixture();
  await page.evaluate((html) => document.querySelector("main")!.insertAdjacentHTML("afterbegin", html), PAGE_HTML);
  await mountBar(page, { daemonUrl, token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
}

/** Picks `testId` in comment mode, types `text` and adds it to the draft tray with Ctrl+Enter. */
async function draft(page: Page, testId: string, text: string): Promise<void> {
  await page.getByTestId(testId).click();
  const box = inBar(page, "[data-role=composer-text]");
  await box.fill(text);
  await box.press("Control+Enter");
  await expect(inBar(page, "[data-section=composer]")).toBeHidden();
}

test("drafts several comments, edits and removes one, and sends the rest as one batch", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);

  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "Use a friendlier label");
  // Comment mode stays on for the next pick, and nothing has been sent yet.
  await expect(inBar(page, "[data-role=comment]")).toHaveAttribute("aria-pressed", "true");
  await draft(page, "card", "Too small");
  await draft(page, "logo", "Wrong logo");
  expect(daemon.posts).toHaveLength(0);
  await expect(inBar(page, "[data-role=draft-count]")).toHaveText("3");
  await expect(inBar(page, "[data-role=announce]")).toContainText("3 drafts waiting");

  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  const rows = inBar(page, ".draft");
  await expect(rows.locator(".draft-target")).toHaveText([
    "“Suggestions” · AskBox.svelte:45", "“Fresh start card” · FreshStart.svelte:70", "“Company logo”",
  ]);
  await expect(rows.nth(1).locator(".draft-target")).toHaveAttribute("title",
    'Source: src/components/home/FreshStart.svelte:70:7\nSelector: [data-testid="card"]');

  // Hovering a draft outlines its element.
  await rows.nth(1).hover();
  await expect(inBar(page, "[data-role=pick-marked]")).toBeVisible();
  expect(await inBar(page, "[data-role=pick-marked]").boundingBox()).toEqual(await page.getByTestId("card").boundingBox());

  // Edit the second, remove the third.
  await rows.nth(1).locator("[data-role=draft-edit]").click();
  const area = rows.nth(1).locator("[data-role=draft-text]");
  await expect(area).toBeFocused();
  await area.fill("Make the card text 14px");
  await rows.nth(1).locator("[data-role=draft-save]").click();
  await expect(rows.nth(1).locator(".draft-text")).toHaveText("Make the card text 14px");
  await rows.nth(2).locator("[data-role=draft-remove]").click();
  await expect(rows).toHaveCount(2);
  // Focus moves to the Remove of the draft now last, not to the page.
  await expect(rows.nth(1).locator("[data-role=draft-remove]")).toBeFocused();
  await expect(inBar(page, "[data-role=drafts-send]")).toHaveText("Send all 2");

  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(2);
  const [first, second] = daemon.posts;
  expect(first!.draft).toMatchObject({ text: "Use a friendlier label", target: { sourceLocation: { path: "src/components/AskBox.svelte", line: 45 } } });
  expect(second!.draft).toMatchObject({ text: "Make the card text 14px", target: { selector: '[data-testid="card"]' } });
  const batchId = first!.draft.batchId;
  expect(batchId).toMatch(/^batch-[a-z0-9-]+$/);
  expect(second!.draft.batchId).toBe(batchId);
  // Each comment says how many the batch holds, so an agent can tell when all of it has arrived.
  expect([first!.draft.batchSize, second!.draft.batchSize]).toEqual([2, 2]);
  expect([first!.draft.batchIndex, second!.draft.batchIndex]).toEqual([0, 1]);
  // Both screenshots were taken, the sprite icon's included.
  expect(first!.draft.screenshotUnavailableReason).toBeNull();
  expect(first!.screenshot).not.toBeNull();
  expect(second!.screenshot).not.toBeNull();

  // The tray empties, the inbox opens with both threads, and the count is announced.
  await expect(inBar(page, "[data-role=draft-count]")).toBeHidden();
  await expect(inBar(page, "[data-role=inbox-toggle]")).toHaveAttribute("aria-expanded", "true");
  await expect(inBar(page, ".thread")).toHaveCount(2);
  await expect(inBar(page, "[data-role=announce]")).toHaveText("Sent 2 comments as one batch.");
});

test("keeps a draft the daemon refused and retries it in the same batch", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "First");
  await draft(page, "card", "Second");
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");

  daemon.failFeedback = 409;
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, "[data-role=drafts-error]")).toHaveText("2 of 2 not sent; Send all tries them again in the same batch.");
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(2);
  await expect(inBar(page, ".draft .composer-error").first()).toContainText("409");

  daemon.failFeedback = null;
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(2);
  const ids = daemon.posts.map((post) => post.draft.batchId);
  expect(new Set(ids).size).toBe(1);
  expect(daemon.posts.map((post) => post.draft.batchIndex)).toEqual([0, 1]);
  await expect(inBar(page, ".draft")).toHaveCount(0);
});

test("a draft added while a batch is being sent waits for the next batch and is not reported as failed", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "First");
  await draft(page, "card", "Second");
  let release!: () => void;
  daemon.holdFeedback = new Promise<void>((resolve) => {
    release = resolve;
  });
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.requests.filter((request) => request.method === "POST").length).toBe(1);
  // Comment mode is still on: pick and draft another while the batch is on its way.
  await draft(page, "logo", "Third, later");
  release();
  daemon.holdFeedback = null;
  await expect.poll(() => daemon.posts.length).toBe(2);
  await expect(inBar(page, ".draft")).toHaveCount(1);
  await expect(inBar(page, ".draft[data-state=draft] .draft-text")).toHaveText("Third, later");
  await expect(inBar(page, "[data-role=drafts-error]")).toBeHidden();
  await expect(inBar(page, "[data-role=announce]")).toHaveText("Sent 2 comments as one batch.");

  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(3);
  const [first, , third] = daemon.posts;
  expect(third!.draft.batchId).toMatch(/^batch-/);
  expect(third!.draft.batchId).not.toBe(first!.draft.batchId);
  expect(third!.draft.batchSize).toBe(1);
});

test("a retry with a new draft keeps every comment's place in the batch distinct", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A fails first");
  await draft(page, "card", "B");
  daemon.failFeedbackText = "A fails first";
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, "[data-role=drafts-error]")).toContainText("1 of 2 not sent");
  await draft(page, "logo", "C, added before the retry");
  daemon.failFeedbackText = null;
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(3);
  const sent = Object.fromEntries(daemon.posts.map((post) => [post.draft.text, [post.draft.batchIndex, post.draft.batchSize]]));
  expect(sent).toEqual({ "B": [1, 2], "A fails first": [0, 3], "C, added before the retry": [2, 3] });
  expect(new Set(daemon.posts.map((post) => post.draft.batchId)).size).toBe(1);
});

test("a draft withdrawn after a failed send no longer counts toward its batch", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  daemon.failFeedback = 409;
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(2);
  daemon.failFeedback = null;
  await inBar(page, ".draft").nth(1).locator("[data-role=draft-remove]").click();
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(1);
  expect(daemon.posts[0]!.draft).toMatchObject({ text: "A", batchIndex: 0, batchSize: 1 });
});

test("a draft that may already be stored still counts toward its batch when withdrawn", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  // Both are stored, but no answer comes back, and the store cannot be asked: the bar cannot tell.
  daemon.dropFeedbackAnswer = true;
  daemon.failBatchLookup = 500;
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(2);
  await expect(inBar(page, ".draft .composer-error").first()).toContainText("may already be stored");
  daemon.dropFeedbackAnswer = false;
  daemon.failBatchLookup = null;
  await inBar(page, ".draft").first().locator("[data-role=draft-remove]").click();
  // Edited, B is no longer the comment the store holds at its place, so it is sent again there.
  await editDraft(page, 0, "B, edited");
  await inBar(page, "[data-role=drafts-send]").click();
  // B was held back the first time: nothing showed where A went, so it was not posted unguarded after it.
  await expect.poll(() => daemon.posts.length).toBe(2);
  expect(daemon.posts[1]!.draft).toMatchObject({ text: "B, edited", batchIndex: 1, batchSize: 2, batchContinues: "posted-1" });
});

test("a send whose answer was lost is matched with the stored comment and not sent again", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  await page.keyboard.press("Escape");
  daemon.dropFeedbackAnswer = true;
  daemon.failBatchLookup = 500;
  daemon.failFeedbackText = "B";
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(2);
  daemon.dropFeedbackAnswer = false;
  daemon.failBatchLookup = null;
  daemon.failFeedbackText = null;
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft")).toHaveCount(0);
  // A was stored the first time: only B is posted, continuing from A.
  expect(daemon.posts.map((post) => post.draft.text)).toEqual(["A", "B"]);
  expect(daemon.posts[1]!.draft).toMatchObject({ batchId: daemon.posts[0]!.draft.batchId, batchIndex: 1, batchContinues: "posted-1" });
  await expect(inBar(page, "[data-role=announce]")).toHaveText("Sent 2 comments as one batch.");
});

test("a batch that ends with the store's copies alone records its reduced size", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  await draft(page, "logo", "C");
  await page.keyboard.press("Escape");
  // A is stored; B is refused; C is stored, but its answer is lost and the check after it fails.
  daemon.failFeedbackText = "B";
  daemon.dropFeedbackAnswerText = "C";
  daemon.failBatchLookup = 500;
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(2);
  daemon.failFeedbackText = null;
  daemon.dropFeedbackAnswerText = null;
  daemon.failBatchLookup = null;
  // The user removes B and retries: the store has C, so nothing is posted, and the batch now holds two.
  await inBar(page, ".draft").first().locator("[data-role=draft-remove]").click();
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft")).toHaveCount(0);
  expect(daemon.posts.map((post) => post.draft.text)).toEqual(["A", "C"]);
  const batchId = daemon.posts[0]!.draft.batchId!;
  expect(daemon.batchSizes).toEqual([{ batchId, size: 2 }]);
  expect(daemon.store.records.filter((record) => record.batchId === batchId).map((record) => record.batchSize)).toEqual([2, 2]);
});

test("a refused draft sent again leaves the batch's size alone", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  await page.keyboard.press("Escape");
  daemon.failFeedbackText = "B";
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(1);
  daemon.failFeedbackText = null;
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft")).toHaveCount(0);
  expect(daemon.store.records.map((record) => record.batchSize)).toEqual([2, 2]);
  // Both went with the batch's final size, so nothing asks to record it.
  expect(daemon.batchSizes).toEqual([]);
});

test("a batch size the daemon could not record is recorded at the next Send all", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  await page.keyboard.press("Escape");
  // A is stored, but its answer is lost and the check after it fails; B is refused.
  daemon.dropFeedbackAnswerText = "A";
  daemon.failFeedbackText = "B";
  daemon.failBatchLookup = 500;
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(2);
  daemon.dropFeedbackAnswerText = null;
  daemon.failFeedbackText = null;
  daemon.failBatchLookup = null;
  // B is removed; the store has A, so the batch now holds one, but the size update fails.
  daemon.failBatchSize = true;
  await inBar(page, ".draft").last().locator("[data-role=draft-remove]").click();
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft")).toHaveCount(0);
  const batchId = daemon.posts[0]!.draft.batchId!;
  await expect.poll(() => daemon.batchSizes.length).toBe(1);
  daemon.failBatchSize = false;
  // The next Send all records it, after posting its own draft.
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "logo", "C");
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft")).toHaveCount(0);
  expect(daemon.batchSizes).toEqual([{ batchId, size: 1 }, { batchId, size: 1 }]);
  expect(daemon.store.records.find((record) => record.batchId === batchId)!.batchSize).toBe(1);
});

test("a custom element with an unusual labels property can still be picked", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await page.evaluate(() => {
    class OddLabels extends HTMLElement {
      get labels() {
        return 42;
      }
    }
    customElements.define("odd-labels", OddLabels);
    document.querySelector("main")!.insertAdjacentHTML("afterbegin", '<odd-labels data-testid="odd" style="display: block; width: 80px">Odd one</odd-labels>');
  });
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("odd").click();
  await expect(inBar(page, "[data-role=composer-target]")).toHaveText("On “Odd one”");
});

for (const commentMode of [true, false]) {
  test(`Escape cancels a draft edit from any editor control with comment mode ${commentMode ? "on" : "off"}`, async ({ page, openFixture, fixtureServer }) => {
    const daemon = await fakeDaemon(page, fixtureServer.origin);
    await open(page, openFixture, daemon.url, daemon.token);
    const commentButton = inBar(page, "[data-role=comment]");
    await commentButton.click();
    await draft(page, "suggest", "Another draft");
    await draft(page, "card", "Original");
    if (!commentMode) await page.keyboard.press("Escape");
    await openPanel(page, "drafts");
    if (commentMode) {
      await page.evaluate(() => {
        document.addEventListener("keydown", (event) => {
          const target = event.composedPath()[0];
          if (event.key === "Escape" && target instanceof Element &&
            target.matches("[data-role=draft-text], [data-role=draft-cancel], [data-role=draft-save]")) {
            event.stopPropagation();
          }
        }, { capture: true });
      });
    }
    const row = inBar(page, ".draft").nth(1);
    const edit = row.locator("[data-role=draft-edit]");
    const area = row.locator("[data-role=draft-text]");
    const controls = [area, row.locator("[data-role=draft-cancel]"), row.locator("[data-role=draft-save]")];

    for (const [tabCount, control] of controls.entries()) {
      await edit.click();
      await expect(area).toBeFocused();
      await area.fill("Changed, then abandoned");
      for (let tab = 0; tab < tabCount; tab++) await page.keyboard.press("Tab");
      await expect(control).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(area).toHaveCount(0);
      await expect(row.locator(".draft-text")).toHaveText("Original");
      await expect(edit).toBeFocused();
      await expect(inBar(page, "[data-section=drafts]")).toBeVisible();
      await expect(commentButton).toHaveAttribute("aria-pressed", String(commentMode));
    }

    // Escape resumes its usual behavior once the edit has closed.
    await page.keyboard.press("Escape");
    if (commentMode) {
      await expect(commentButton).toHaveAttribute("aria-pressed", "false");
    } else {
      await expect(inBar(page, "[data-section=drafts]")).toBeHidden();
    }
  });
}

test("with a draft waiting, the collapsed toolbar shows only its logo, and clicking it brings Drafts back", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "card", "Waiting");
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    document.querySelector("iterbar-bar")!.expanded = false;
  });
  await page.locator("#page-text").click();
  await expect(inBar(page, "[data-role=inbox-toggle]")).toBeHidden();
  // Hovering never expands it.
  await inBar(page, "[data-role=logo]").hover();
  await page.waitForTimeout(200);
  await expect(inBar(page, "[data-role=inbox-toggle]")).toBeHidden();
  await inBar(page, "[data-role=logo]").click();
  await expect(inBar(page, "[data-role=draft-count]")).toHaveText("1");
});

test("one draft is edited at a time", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "One");
  await draft(page, "card", "Two");
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=draft-edit]").first().click();
  await expect(inBar(page, "[data-role=draft-text]")).toBeFocused();
  await expect(inBar(page, "[data-role=draft-edit]")).toBeDisabled();
  // A draft added meanwhile re-renders the tray without pulling focus back into the editor.
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "logo", "Three");
  await expect(inBar(page, "[data-role=draft-text]")).not.toBeFocused();
  await expect(inBar(page, "[data-role=draft-text]")).toHaveValue("One");
});

test("a send whose answer was lost is checked at once, and the next comment continues from it", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  // A is stored but its answer is lost; the bar asks the store before posting B.
  await page.route(`${daemon.url}/feedback`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    daemon.dropFeedbackAnswer = daemon.posts.length === 0;
    return route.fallback();
  });
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(2);
  await expect(inBar(page, ".draft")).toHaveCount(0);
  expect(daemon.posts[1]!.draft).toMatchObject({ text: "B", batchIndex: 1, batchContinues: "posted-1" });
  await expect(inBar(page, "[data-role=announce]")).toHaveText("Sent 2 comments as one batch.");
});

/** Edits the tray's draft at `index` to `text`. */
async function editDraft(page: Page, index: number, text: string): Promise<void> {
  await inBar(page, ".draft").nth(index).locator("[data-role=draft-edit]").click();
  const box = inBar(page, ".draft").nth(index).locator("textarea");
  await box.fill(text);
  await box.press("Control+Enter");
  await expect(inBar(page, ".draft").nth(index).locator(".draft-text")).toHaveText(text);
}

/** Points the bar at `daemon`, as when the dev server restarts its daemon on another port or with another token. */
async function switchDaemon(page: Page, daemon: FakeDaemon): Promise<void> {
  await page.evaluate(({ url, token }) => {
    const bar = document.querySelector("iterbar-bar") as HTMLElement & { daemonUrl: string; token: string };
    bar.daemonUrl = url;
    bar.token = token;
  }, { url: daemon.url, token: daemon.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
}

/** Drafts A and B, sends them with B refused, and leaves the drafts panel open: A is stored, B waits in its batch. */
async function sendWithSecondRefused(page: Page, daemon: FakeDaemon): Promise<string> {
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  await page.keyboard.press("Escape");
  daemon.failFeedbackText = "B";
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, "[data-role=drafts-error]")).toContainText("1 of 2 not sent");
  daemon.failFeedbackText = null;
  return daemon.posts[0]!.draft.batchId!;
}

test("a daemon restarted with another port over the same store continues the batch", async ({ page, openFixture, fixtureServer }) => {
  const store = fakeStore();
  const before = await fakeDaemon(page, fixtureServer.origin, [], { store });
  const after = await fakeDaemon(page, fixtureServer.origin, [], { store });
  await open(page, openFixture, before.url, before.token);
  const batchId = await sendWithSecondRefused(page, before);
  await switchDaemon(page, after);
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => after.posts.length).toBe(1);
  expect(after.posts[0]!.draft).toMatchObject({ text: "B", batchId, batchIndex: 1, batchSize: 2, batchContinues: "posted-1" });
  await expect(inBar(page, ".draft")).toHaveCount(0);
});

test("a daemon over another, empty store gets a new batch, and the stored comment is never sent again", async ({ page, openFixture, fixtureServer }) => {
  const before = await fakeDaemon(page, fixtureServer.origin);
  const other = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, before.url, before.token);
  const batchId = await sendWithSecondRefused(page, before);
  await switchDaemon(page, other);
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => other.posts.length).toBe(1);
  expect(other.posts[0]!.draft).toMatchObject({ text: "B", batchIndex: 0, batchSize: 1 });
  expect(other.posts[0]!.draft.batchId).not.toBe(batchId);
  expect(other.posts[0]!.draft).not.toHaveProperty("batchContinues");
});

test("after Delete all, the next Send all starts a new batch and does not recreate the deleted comment", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  const batchId = await sendWithSecondRefused(page, daemon);
  await openPanel(page, "settings");
  await inBar(page, "[data-role=data-delete]").click();
  await inBar(page, "[data-role=data-delete-confirm]").click();
  await expect(inBar(page, "[data-role=settings-message]")).toContainText("Deleted");
  expect(daemon.store.records).toEqual([]);
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(2);
  expect(daemon.posts.map((post) => post.draft.text)).toEqual(["A", "B"]);
  expect(daemon.posts[1]!.draft.batchId).not.toBe(batchId);
  expect(daemon.posts[1]!.draft).toMatchObject({ batchIndex: 0, batchSize: 1 });
  expect(daemon.posts[1]!.draft).not.toHaveProperty("batchContinues");
});

test("after a partial clear, the batch continues from the comments that survived", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  await draft(page, "logo", "C");
  await page.keyboard.press("Escape");
  daemon.failFeedbackText = "C";
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, "[data-role=drafts-error]")).toContainText("1 of 3 not sent");
  daemon.failFeedbackText = null;
  // The latest stored comment, B, is deleted; A is still there.
  daemon.store.records = daemon.store.records.filter((record) => record.text !== "B");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(3);
  expect(daemon.posts[2]!.draft).toMatchObject({
    text: "C", batchId: daemon.posts[0]!.draft.batchId, batchIndex: 2, batchSize: 3, batchContinues: "posted-1",
  });
});

test("a store replaced after the check and before the post refuses the batch, and the retry starts a new one", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  const batchId = await sendWithSecondRefused(page, daemon);
  let release!: () => void;
  daemon.holdFeedback = new Promise<void>((resolve) => {
    release = resolve;
  });
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.requests.filter((request) => request.method === "POST").length).toBe(3);
  // The batch was checked and B is on its way: the store is swapped for an empty one before it is written.
  daemon.store.records = [];
  daemon.holdFeedback = null;
  release();
  await expect(inBar(page, "[data-role=drafts-error]")).toHaveText("1 of 1 not sent; Send all tries it again once the store is checked.");
  await expect(inBar(page, ".draft .composer-error")).toContainText("no longer has this batch's earlier comments");
  expect(daemon.posts).toHaveLength(1);

  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(2);
  expect(daemon.posts[1]!.draft).toMatchObject({ text: "B", batchIndex: 0, batchSize: 1 });
  expect(daemon.posts[1]!.draft.batchId).not.toBe(batchId);
  expect(daemon.posts[1]!.draft).not.toHaveProperty("batchContinues");
  await expect(inBar(page, ".draft")).toHaveCount(0);
});

test("a batch that cannot be checked is not sent, and is sent in the same batch once it can be", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  const batchId = await sendWithSecondRefused(page, daemon);
  daemon.failBatchLookup = 500;
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, "[data-role=drafts-error]")).toContainText("Could not check which comments of this batch the daemon already has");
  expect(daemon.posts).toHaveLength(1);
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(1);

  daemon.failBatchLookup = null;
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(2);
  expect(daemon.posts[1]!.draft).toMatchObject({ text: "B", batchId, batchIndex: 1, batchContinues: "posted-1" });
});

test("says so when an older daemon drops the batch", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  daemon.dropBatch = true;
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "card", "Ungrouped");
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(1);
  await expect(inBar(page, "[data-role=announce]")).toContainText("filed one by one, not as a batch");
  // The tray is empty, and the warning still shows there.
  await expect(inBar(page, "[data-role=drafts-error]")).toBeVisible();
});

test("an older daemon that drops batches still gets every draft after a lost answer", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  daemon.dropBatch = true;
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  await draft(page, "logo", "C");
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  // A is answered without its batch, B is stored but its answer is lost: C is still sent.
  await page.route(`${daemon.url}/feedback`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    daemon.dropFeedbackAnswer = daemon.posts.length === 1;
    return route.fallback();
  });
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(3);
  expect(daemon.posts.map((post) => post.draft.text)).toEqual(["A", "B", "C"]);
  await expect(inBar(page, ".draft")).toHaveCount(1);
  await expect(inBar(page, ".draft .composer-error")).toContainText("may already be stored");

  // B's possible copy is in no batch, so sending it to a batch-aware daemon looks none up, refused or not.
  daemon.dropBatch = false;
  daemon.failFeedbackText = "B";
  const lookups = () => daemon.requests.filter((request) => request.method === "GET" && request.search.includes("batchId")).length;
  const lookedUp = lookups();
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.attempts.length).toBe(4);
  await expect(inBar(page, "[data-role=drafts-error]")).toContainText("may already be stored");
  daemon.failFeedbackText = null;
  await inBar(page, "[data-role=drafts-send]").click();
  // The daemon already filed B's attempt, and answers with that copy rather than file it twice.
  await expect(inBar(page, ".draft")).toHaveCount(0);
  expect(daemon.attempts).toHaveLength(5);
  expect(daemon.posts).toHaveLength(3);
  expect(lookups()).toBe(lookedUp);
});

test("a draft edited after a lost answer is filed with its new text, as a new attempt", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await page.keyboard.press("Escape");
  // A is stored, but its answer and the check after it are both lost.
  daemon.dropFeedbackAnswer = true;
  daemon.failBatchLookup = 500;
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(1);
  daemon.dropFeedbackAnswer = false;
  daemon.failBatchLookup = null;
  await editDraft(page, 0, "A, larger");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft")).toHaveCount(0);
  expect(daemon.posts.map((post) => post.draft.text)).toEqual(["A", "A, larger"]);
  expect(daemon.attempts[1]).not.toBe(daemon.attempts[0]);
});

test("a draft the daemon had already filed in an earlier batch no longer counts toward the new one", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  await page.keyboard.press("Escape");
  // A's first send gets no answer and the check after it fails, so B waits.
  daemon.dropFeedbackAnswer = true;
  daemon.failBatchLookup = 500;
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(2);
  const firstBatch = daemon.posts[0]!.draft.batchId;
  // The next check finds nothing of the batch, as if A were still arriving; A's resend is then answered with the copy
  // already stored for that attempt.
  daemon.dropFeedbackAnswer = false;
  daemon.failBatchLookup = null;
  daemon.lookupMisses = true;
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft")).toHaveCount(0);
  expect(daemon.posts.map((post) => post.draft.text)).toEqual(["A", "B"]);
  expect(daemon.posts[1]!.draft.batchId).not.toBe(firstBatch);
  expect(daemon.posts[1]!.draft).toMatchObject({ batchIndex: 1, batchSize: 1 });
  await expect(inBar(page, "[data-role=announce]")).toHaveText("Sent 2 comments.");
  // Every comment of the new batch went with its final size, so there is nothing to correct.
  expect(daemon.batchSizes).toEqual([]);
});

test("a batch whose last draft turns out to be in an earlier batch records its reduced size", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await draft(page, "suggest", "A");
  await draft(page, "card", "B");
  await page.keyboard.press("Escape");
  // A is refused; B is stored, but its answer is lost and the check after it fails.
  daemon.failFeedbackText = "A";
  daemon.dropFeedbackAnswerText = "B";
  daemon.failBatchLookup = 500;
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(2);
  const firstBatch = daemon.posts.find((post) => post.draft.text === "B")!.draft.batchId;
  // The next check finds nothing of the batch, so a new one starts: A goes in it as one of two, then B's resend is
  // answered with the copy filed in the first batch.
  daemon.failFeedbackText = null;
  daemon.dropFeedbackAnswerText = null;
  daemon.failBatchLookup = null;
  daemon.lookupMisses = true;
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft")).toHaveCount(0);
  const a = daemon.store.records.find((record) => record.text === "A")!;
  expect(a.batchId).not.toBe(firstBatch);
  expect(daemon.batchSizes).toEqual([{ batchId: a.batchId, size: 1 }]);
  expect(daemon.store.records.find((record) => record.id === a.id)!.batchSize).toBe(1);
});

test("every send of a draft carries the same attempt id, and each draft its own", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await sendWithSecondRefused(page, daemon);
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(2);
  const [a, b, retried] = daemon.attempts;
  expect(daemon.attempts).toHaveLength(3);
  expect(a).toMatch(/^attempt-[a-z0-9-]+$/);
  expect(b).toMatch(/^attempt-[a-z0-9-]+$/);
  expect(b).not.toBe(a);
  expect(retried).toBe(b);
});

test("the page's own style attribute on the root survives comment mode", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await page.evaluate(() => document.documentElement.setAttribute("style", ""));
  await page.keyboard.press("c");
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => document.documentElement.getAttribute("style"))).toBe("");
});

test("the composer opens next to its element under a page zoom", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await page.addStyleTag({ content: "html { zoom: 1.5 }" });
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("card").click();
  const card = (await page.getByTestId("card").boundingBox())!;
  const composer = (await inBar(page, ".composer").boundingBox())!;
  expect(Math.abs(composer.x - card.x)).toBeLessThan(2);
  expect(composer.y).toBeGreaterThanOrEqual(card.y + card.height);
  expect(composer.y).toBeLessThan(card.y + card.height + 20);
});

test("a single comment is still sent on its own, without a batch", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("card").click();
  // The composer opens next to the picked element and names it readably, with the selector on hover.
  const target = inBar(page, "[data-role=composer-target]");
  await expect(target).toHaveText("On “Fresh start card” · FreshStart.svelte:70");
  await expect(target).toHaveAttribute("title", /Selector: \[data-testid="card"\]/u);
  const card = (await page.getByTestId("card").boundingBox())!;
  const composer = (await inBar(page, ".composer").boundingBox())!;
  expect(composer.y).toBeGreaterThanOrEqual(card.y + card.height);
  expect(composer.y).toBeLessThan(card.y + card.height + 20);
  await inBar(page, "[data-role=composer-text]").fill("Send me now");
  await inBar(page, "[data-role=composer-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(1);
  expect(daemon.posts[0]!.draft).not.toHaveProperty("batchId");
  await expect(inBar(page, "[data-role=comment]")).toHaveAttribute("aria-pressed", "false");
});

test("captures an element whose icon uses a sprite id with a colon", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("suggest").click();
  await inBar(page, "[data-role=composer-text]").fill("Icon check");
  await inBar(page, "[data-role=composer-send]").click();
  await expect.poll(() => daemon.posts.length).toBe(1);
  const { draft: sent, screenshot } = daemon.posts[0]!;
  expect(sent.screenshotUnavailableReason).toBeNull();
  expect(screenshot).not.toBeNull();
  expect(errors).toEqual([]);
});

test("the inbox wraps long comments and replies, shows statuses, filters, and keeps its padding when a thread opens", async ({ page, openFixture, fixtureServer }) => {
  const long = `${"A long comment that must wrap inside the panel rather than being cut off at its edge. ".repeat(4)}Unbroken${"x".repeat(120)}`;
  const first = comment(long);
  const daemon = await fakeDaemon(page, fixtureServer.origin, [first, comment("Being worked on", { status: "working" }), comment("Finished", { status: "done" })]);
  await openFixture();
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.token });
  await openPanel(page, "inbox");
  await expect(inBar(page, "[data-role=open-count]")).toHaveText("2");
  await expect(inBar(page, "[data-filter]")).toHaveText(["All3", "Open1", "In progress1", "Done1", "Archived0"]);

  daemon.send({
    schemaVersion: SCHEMA_VERSION,
    type: "feedback.updated",
    feedback: {
      ...first,
      updatedAt: new Date(Date.parse(first.updatedAt) + 1000).toISOString(),
      replies: [{ id: "r1", author: { kind: "agent", name: "Claude" }, text: `Done: ${"changed the copy ".repeat(12)}${"y".repeat(100)}`, createdAt: first.updatedAt }],
    },
  });
  const thread = inBar(page, `[data-feedback-id="${first.id}"]`);
  await expect(thread.locator(".thread-count")).toHaveText("1 reply");
  const panel = (await inBar(page, ".panel-body").boundingBox())!;
  const text = thread.locator(".thread-text");
  const before = (await text.boundingBox())!;
  expect(before.x + before.width).toBeLessThanOrEqual(panel.x + panel.width);

  await thread.locator("summary").click();
  const after = (await text.boundingBox())!;
  // Opening a thread does not move its content sideways, and the full text and the reply wrap inside the panel.
  expect(after.x).toBe(before.x);
  expect(after.height).toBeGreaterThan(before.height);
  for (const part of [text, thread.locator(".reply")]) {
    const box = (await part.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width);
    expect(await part.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  }
  // Between the comment and its replies there is only a labelled details line, never a bare "/" for the root page.
  expect(await thread.locator(".thread-content > *").evaluateAll((parts) => parts.map((part) => part.className))).toEqual(["thread-meta muted", "replies"]);
  await expect(thread.locator(".thread-meta")).toHaveText("Page /page");

  await inBar(page, "[data-filter=progress]").click();
  await expect(inBar(page, ".thread:not([hidden]) .thread-text")).toHaveText(["Being worked on"]);
  await expect(inBar(page, ".thread:not([hidden]) .badge")).toHaveText(["In progress"]);
  await inBar(page, "[data-filter=done]").click();
  await expect(inBar(page, ".thread:not([hidden]) .badge")).toHaveText(["Done"]);
});

test("a draft gets a dashed pin on its element that opens it, and Inbox and Drafts share one sheet", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  // One toolbar button for both, labelled Inbox; no Drafts button.
  await expect(inBar(page, "[data-role=drafts-toggle]")).toHaveCount(0);
  await expect(inBar(page, "[data-role=inbox-toggle] .tool-label")).toHaveText("Inbox");

  await inBar(page, "[data-role=comment]").click();
  await draft(page, "card", "Too small");
  await page.keyboard.press("Escape");
  const pin = inBar(page, "[data-role=draft-pin]:not([hidden])");
  await expect(pin).toHaveCount(1);
  // Neutral and dashed, not the accent fill of a sent thread's pin.
  const style = await pin.evaluate((element) => {
    const computed = getComputedStyle(element);
    return { border: computed.borderTopStyle, background: computed.backgroundColor };
  });
  expect(style.border).toBe("dashed");
  const accent = await page.evaluate(() => getComputedStyle(document.querySelector("iterbar-bar")!.shadowRoot!.querySelector(".dock")!).getPropertyValue("--ib-accent"));
  expect(style.background).not.toContain(accent.trim());
  const card = (await page.getByTestId("card").boundingBox())!;
  const box = (await pin.boundingBox())!;
  expect(box.x + box.width / 2).toBeCloseTo(card.x + card.width, 0);

  // Clicking it opens the sheet on the Drafts tab at that draft.
  await pin.click();
  await expect(inBar(page, "[data-role=drafts-tab]")).toHaveAttribute("aria-selected", "true");
  await expect(inBar(page, "[data-role=drafts-tab-count]")).toHaveText("1");
  await expect(inBar(page, ".draft[data-revealed]")).toHaveCount(1);
  await expect(inBar(page, ".draft [data-role=draft-edit]")).toBeFocused();
  // The tabs switch the sheet; the toolbar button stays expanded for both.
  await inBar(page, "[data-role=inbox-tab]").click();
  await expect(inBar(page, "[data-section=threads]")).toBeVisible();
  await expect(inBar(page, "[data-role=inbox-toggle]")).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("ArrowRight");
  await expect(inBar(page, "[data-role=drafts-tab]")).toHaveAttribute("aria-selected", "true");

  // Sent, the draft's pin goes.
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(pin).toHaveCount(0);
});

/**
 * Drafts `texts`, opens Drafts and presses Send all from the keyboard with the daemon holding the first post; resolves
 * once that post has arrived, with a function that lets the daemon answer.
 */
async function sendAllFromKeyboard(page: Page, daemon: FakeDaemon, texts: readonly string[]): Promise<() => void> {
  await inBar(page, "[data-role=comment]").click();
  for (const [index, text] of texts.entries()) await draft(page, ["suggest", "card", "logo"][index]!, text);
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  let release!: () => void;
  daemon.holdFeedback = new Promise<void>((resolve) => {
    release = resolve;
  });
  await inBar(page, "[data-role=drafts-send]").focus();
  await page.keyboard.press("Enter");
  // The first comment's post is held (other posts, such as the page's slots, are not).
  await expect.poll(() => daemon.requests.some((request) => request.method === "POST" && request.path === "/feedback")).toBe(true);
  return () => {
    daemon.holdFeedback = null;
    release();
  };
}

test("Send all from the keyboard keeps focus in the panel while sending, then moves it into the inbox", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  const release = await sendAllFromKeyboard(page, daemon, ["First", "Second"]);
  // Send all is disabled while the batch is sent: focus waits on the panel's Close button.
  await expect(inBar(page, "[data-role=drafts-send]")).toBeDisabled();
  await expect(inBar(page, "[data-role=panel-close]")).toBeFocused();
  release();
  await expect.poll(() => daemon.posts.length).toBe(2);
  // The tray empties and the inbox opens with focus on its first control.
  await expect(inBar(page, "[data-role=inbox-tab]")).toHaveAttribute("aria-selected", "true");
  await expect(inBar(page, "[data-role=inbox-filters] [data-filter=all]")).toBeFocused();
});

test("Send all leaves focus where the user moved it during the send", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon.url, daemon.token);
  const release = await sendAllFromKeyboard(page, daemon, ["First"]);
  await expect(inBar(page, "[data-role=panel-close]")).toBeFocused();
  // The user goes back to the page while the batch is on its way.
  await page.getByTestId("suggest").focus();
  release();
  await expect.poll(() => daemon.posts.length).toBe(1);
  await expect(inBar(page, "[data-role=inbox-tab]")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("suggest")).toBeFocused();
});
