import type { Page } from "@playwright/test";
import { evidenceWindowSchema } from "@iterbar/core";
import { fakeDaemon, type FakeDaemon } from "./support/fake-daemon.js";
import { expect, inBar, mountBar, openPanel, test } from "./support/fixtures.js";

// The bar's side of evidence: the composer's count and option, the draft tray's count and Remove evidence, the window
// opening when a comment is sent (Send, or Send all for drafts), what a comment posts, and the collectors and pending
// sends following the bar's `evidence` property and its place in the document. The
// example apps' end-to-end tests check the window and redaction against a real daemon.

const PAGE_HTML = `
<section style="display: flex; gap: 48px; align-items: flex-start">
  <button type="button" data-testid="first">First</button>
  <button type="button" data-testid="second">Second</button>
  <button type="button" data-testid="third">Third</button>
  <button type="button" data-testid="fourth">Fourth</button>
  <button type="button" data-testid="fifth">Fifth</button>
</section>`;

/** What every value a page writes into a console or error event becomes in the attachment. */
const MASKED = "[Masked]";

/** How long a test waits for a comment that carries evidence: the window's last 5 s, then the post. */
const EVIDENCE_SEND_TIMEOUT_MS = 20_000;

interface EvidenceFile {
  schemaVersion: number;
  window: { start: number; end: number };
  omittedEvents: number;
  events: {
    kind: string; url?: string; type?: string; direction?: string; size?: number; seq: number; timestamp: number;
    level?: string; args?: unknown[]; source?: string; message?: string; name?: string; stack?: string; filename?: string;
    lineno?: number; colno?: number; value?: unknown;
  }[];
}

async function open(page: Page, openFixture: (path?: string) => Promise<void>, daemon: FakeDaemon): Promise<void> {
  await openFixture();
  await page.evaluate((html) => document.querySelector("main")!.insertAdjacentHTML("afterbegin", html), PAGE_HTML);
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.token, evidence: true });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
}

function readEvidence(buffer: Buffer | null): EvidenceFile {
  expect(buffer).not.toBeNull();
  return JSON.parse(buffer!.toString("utf8")) as EvidenceFile;
}

/** A path the page requests to record one event, named by the text after it. */
const MARK_PATH = "/evidence-mark/";

/** Records one page event: a request, finished before this returns, whose path names it `text`. */
async function mark(page: Page, text: string): Promise<void> {
  await page.evaluate((path) => fetch(path).then(() => undefined, () => undefined), `${MARK_PATH}${encodeURIComponent(text)}`);
}

/** A WebSocket the page can open, which the test answers: it echoes what it is sent. */
const SOCKET_URL = "ws://127.0.0.1:9/evidence-socket";

/**
 * Answers {@link SOCKET_URL} with an echo. Called before the page loads: Playwright replaces the page's `WebSocket` when
 * a route is added, so catchfn, which starts later, wraps Playwright's and records the page's sends.
 */
async function routeSocket(page: Page): Promise<void> {
  await page.routeWebSocket(SOCKET_URL, (socket) => socket.onMessage((message) => socket.send(message)));
}

/**
 * Opens a WebSocket in the page ({@link routeSocket} first), sends one message, and waits for its echo before closing
 * it. catchfn trusts none of the routed socket's own events, so the send is what it records.
 */
async function socketTraffic(page: Page): Promise<void> {
  await page.evaluate((url) => new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.onopen = () => socket.send("hello");
    socket.onmessage = () => { socket.close(); resolve(); };
    socket.onerror = () => reject(new Error("the routed WebSocket failed"));
  }), SOCKET_URL);
}

const markTexts = (file: EvidenceFile): string[] => file.events.flatMap((event) => {
  const at = event.kind === "network" ? event.url?.indexOf(MARK_PATH) ?? -1 : -1;
  return at < 0 ? [] : [decodeURIComponent(event.url!.slice(at + MARK_PATH.length))];
});

test("the composer counts the last 30 s of evidence; a comment sent with it waits 5 s and carries it, an unticked one none", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon);
  await mark(page, "before the comment");

  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await expect(inBar(page, "[data-role=composer-evidence]")).toBeChecked();
  await expect(inBar(page, "[data-role=composer-evidence-count]")).toHaveText("1 event in the last 30 s");
  // The count follows the page while the composer is open.
  await mark(page, "while writing");
  await expect(inBar(page, "[data-role=composer-evidence-count]")).toHaveText("2 events in the last 30 s");

  await inBar(page, "[data-role=composer-text]").fill("With evidence");
  const sentAt = Date.now();
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await expect(inBar(page, "[data-role=composer-evidence-count]")).toHaveText("Collecting 5 s more…");
  await expect(inBar(page, "[data-role=composer-evidence]")).toBeDisabled();
  await mark(page, "just after sending");
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(1);

  const [post] = daemon.posts;
  // Posted once the window's last 5 s are over, not before.
  expect(post!.receivedAt - sentAt).toBeGreaterThanOrEqual(4900);
  const file = readEvidence(post!.evidence);
  expect(markTexts(file)).toEqual(["before the comment", "while writing", "just after sending"]);
  expect(file.window.end - file.window.start).toBe(35_000);
  expect(file.omittedEvents).toBe(0);
  const window = post!.draft.evidenceWindow!;
  expect(evidenceWindowSchema.parse(window)).toEqual({
    start: new Date(file.window.start).toISOString(), end: new Date(file.window.end).toISOString(), eventCount: 3,
  });
  // The thread the comment became says how much evidence it carries.
  await openPanel(page, "inbox");
  await expect(inBar(page, ".thread-meta").first()).toContainText("Evidence: 3 events");

  // Unticked, the comment goes at once and without evidence; the next comment starts ticked again.
  await page.keyboard.press("Escape");
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("second").click();
  await inBar(page, "[data-role=composer-evidence]").uncheck();
  await expect(inBar(page, "[data-role=composer-evidence-count]")).toHaveText("Not attached");
  await inBar(page, "[data-role=composer-text]").fill("Without evidence");
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(2);
  expect(daemon.posts[1]!.draft.evidenceWindow).toBeNull();
  expect(daemon.posts[1]!.evidence).toBeNull();
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await expect(inBar(page, "[data-role=composer-evidence]")).toBeChecked();
});

test("removing a draft's evidence after a failed send makes its resend a new attempt", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon);
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await inBar(page, "[data-role=composer-text]").fill("Drop its evidence");
  await inBar(page, "[data-role=composer-text]").press("Control+Enter");
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  daemon.failFeedbackText = "Drop its evidence";
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.attempts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(1);
  await expect(inBar(page, ".draft[data-state=failed]")).toHaveCount(1);
  daemon.failFeedbackText = null;
  await inBar(page, ".draft").first().locator("[data-role=draft-evidence-remove]").click();
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(1);
  expect(daemon.posts[0]!.evidence).toBeNull();
  expect(daemon.attempts).toHaveLength(2);
  expect(daemon.attempts[1]).not.toBe(daemon.attempts[0]);
});

test("a draft's evidence window opens at Send all: older events are left out, a draft being edited keeps its editor, and a removed one goes without", async ({ page, openFixture, fixtureServer }) => {
  // The page's clock runs as usual; the test moves it forward to put events outside the window.
  await page.clock.install();
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon);
  await mark(page, "when the drafts were added");

  await inBar(page, "[data-role=comment]").click();
  for (const [testId, text] of [["first", "Keep its evidence"], ["second", "Drop its evidence"]] as const) {
    await page.getByTestId(testId).click();
    await inBar(page, "[data-role=composer-text]").fill(text);
    await inBar(page, "[data-role=composer-text]").press("Control+Enter");
    await expect(inBar(page, "[data-section=composer]")).toBeHidden();
  }
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  const rows = inBar(page, ".draft");
  const evidenceLine = (index: number) => rows.nth(index).locator("[data-role=draft-evidence]");
  await expect(evidenceLine(0)).toHaveText("Evidence attached when sent: 1 event in the last 30 s");
  await expect(evidenceLine(1)).toHaveText("Evidence attached when sent: 1 event in the last 30 s");

  // Send all comes 40 s later: what happened around the add has left the window, the count follows the page.
  await page.clock.setSystemTime(await page.evaluate(() => Date.now() + 40_000));
  await expect(evidenceLine(0)).toHaveText("Evidence attached when sent: 0 events in the last 30 s");
  await mark(page, "just before Send all");
  await expect(evidenceLine(0)).toHaveText("Evidence attached when sent: 1 event in the last 30 s");

  // The counts are refreshed in place: a draft being edited keeps its editor, its text and its selection.
  await rows.nth(0).locator("[data-role=draft-edit]").click();
  const editor = rows.nth(0).locator("[data-role=draft-text]");
  await editor.fill("Unsaved edit");
  await editor.evaluate((area) => {
    (area as HTMLTextAreaElement & { original?: boolean }).original = true;
    (area as HTMLTextAreaElement).setSelectionRange(2, 7);
  });
  await mark(page, "while editing");
  await expect(evidenceLine(1)).toHaveText("Evidence attached when sent: 2 events in the last 30 s");
  expect(await editor.evaluate((area) => {
    const textArea = area as HTMLTextAreaElement & { original?: boolean };
    return { original: textArea.original, value: textArea.value, start: textArea.selectionStart, end: textArea.selectionEnd, focused: textArea.matches(":focus") };
  })).toEqual({ original: true, value: "Unsaved edit", start: 2, end: 7, focused: true });
  await editor.press("Escape");

  await rows.nth(1).locator("[data-role=draft-evidence-remove]").click();
  await expect(evidenceLine(1)).toHaveText("No evidence attached");
  await expect(rows.nth(1).locator("[data-role=draft-evidence-remove]")).toHaveCount(0);
  await expect(rows.nth(1).locator("[data-role=draft-remove]")).toBeFocused();
  await expect(inBar(page, "[data-role=announce]")).toContainText("Evidence removed");

  const pressedAt = await page.evaluate(() => Date.now());
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(evidenceLine(0)).toContainText("collecting 5 s more");
  await mark(page, "just after Send all");
  // After the window's last 5 s, before the batch is posted: left out.
  await page.clock.setSystemTime(pressedAt + 6_000);
  await mark(page, "too late");
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(2);
  const [kept, dropped] = daemon.posts;
  expect(kept!.draft.text).toBe("Keep its evidence");
  const file = readEvidence(kept!.evidence);
  expect(markTexts(file)).toEqual(["just before Send all", "while editing", "just after Send all"]);
  expect(file.window.start).toBeGreaterThanOrEqual(pressedAt - 30_000);
  expect(file.window.end - file.window.start).toBe(35_000);
  expect(kept!.draft.evidenceWindow?.eventCount).toBe(3);
  expect(dropped!.draft.text).toBe("Drop its evidence");
  expect(dropped!.draft.evidenceWindow).toBeNull();
  expect(dropped!.evidence).toBeNull();
});

test("turning evidence off stops a send and a Send all still collecting, the batch's later posts and a failed draft's retry carry none", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon);
  const setEvidence = (on: boolean) => page.evaluate((value) => {
    (document.querySelector("iterbar-bar") as unknown as { evidence: boolean }).evidence = value;
  }, on);
  await mark(page, "an error on the page");

  // Sent on its own: turned off while collecting, it is posted at once, without evidence.
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await inBar(page, "[data-role=composer-text]").fill("Sent alone");
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await expect(inBar(page, "[data-role=composer-evidence-count]")).toHaveText("Collecting 5 s more…");
  await setEvidence(false);
  await expect.poll(() => daemon.posts.length, { timeout: 3_000 }).toBe(1);
  expect(daemon.posts[0]!.draft.evidenceWindow).toBeNull();
  expect(daemon.posts[0]!.evidence).toBeNull();

  // Send all: off while its window is being collected, no draft carries evidence.
  await setEvidence(true);
  // Each on an element of its own: a draft's pin covers its element.
  const addDrafts = async (drafts: readonly (readonly [testId: string, text: string])[]) => {
    await inBar(page, "[data-role=comment]").click();
    for (const [testId, text] of drafts) {
      await page.getByTestId(testId).click();
      await inBar(page, "[data-role=composer-text]").fill(text);
      await inBar(page, "[data-role=composer-text]").press("Control+Enter");
      await expect(inBar(page, "[data-section=composer]")).toBeHidden();
    }
    await page.keyboard.press("Escape");
    await openPanel(page, "drafts");
  };
  await addDrafts([["second", "Collecting when turned off"]]);
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft [data-role=draft-evidence]")).toContainText("collecting 5 s more");
  await setEvidence(false);
  await expect.poll(() => daemon.posts.length, { timeout: 3_000 }).toBe(2);
  expect(daemon.posts[1]!.draft.evidenceWindow).toBeNull();
  expect(daemon.posts[1]!.evidence).toBeNull();

  // Off while the batch's first draft is being posted: the drafts after it go without, and so does a refused one's retry.
  await setEvidence(true);
  await addDrafts([["third", "Posted with evidence"], ["fourth", "Posted after it was turned off"], ["fifth", "Refused at first"]]);
  daemon.failFeedbackText = "Refused at first";
  let release = () => {};
  daemon.holdFeedback = new Promise((resolve) => {
    release = resolve;
  });
  const posting = () => daemon.requests.filter((request) => request.method === "POST" && request.path === "/feedback").length;
  const before = posting();
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(posting, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(before + 1);
  await setEvidence(false);
  daemon.holdFeedback = null;
  release();
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(4);
  expect(daemon.posts[2]!.draft.text).toBe("Posted with evidence");
  expect(daemon.posts[2]!.evidence).not.toBeNull();
  expect(daemon.posts[3]!.draft.text).toBe("Posted after it was turned off");
  expect(daemon.posts[3]!.draft.evidenceWindow).toBeNull();
  expect(daemon.posts[3]!.evidence).toBeNull();
  const refused = inBar(page, ".draft");
  await expect(refused).toHaveCount(1);
  await expect(refused.locator("[data-role=draft-evidence]")).toHaveText("No evidence attached");

  // Back on, the refused draft stays without: its evidence was dropped when evidence was turned off.
  await setEvidence(true);
  daemon.failFeedbackText = null;
  await inBar(page, "[data-role=drafts-send]").click();
  await expect.poll(() => daemon.posts.length, { timeout: 3_000 }).toBe(5);
  expect(daemon.posts[4]!.draft.text).toBe("Refused at first");
  expect(daemon.posts[4]!.draft.evidenceWindow).toBeNull();
  expect(daemon.posts[4]!.evidence).toBeNull();
});

test("evidence removed after it was ready is not posted, even when evidence is turned back on before the post", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  // The screenshot waits for the images in the picked element: a held image keeps the post back past the window.
  const held = (path: string): Promise<() => void> => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const body = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="#c60"/></svg>';
    return page.route(`${fixtureServer.origin}${path}`, async (route) => {
      await released;
      await route.fulfill({ status: 200, contentType: "image/svg+xml", headers: { "cache-control": "no-store" }, body });
    }).then(() => release);
  };
  const releaseAlone = await held("/held-alone.svg");
  const releaseBatch = await held("/held-batch.svg");
  await open(page, openFixture, daemon);
  await page.evaluate(() => document.querySelector("main")!.insertAdjacentHTML("afterbegin", `
    <button type="button" data-testid="alone"><img src="/held-alone.svg" width="4" height="4" alt=""> Alone</button>
    <button type="button" data-testid="batch"><img src="/held-batch.svg" width="4" height="4" alt=""> Batch</button>`));
  const setEvidence = (on: boolean) => page.evaluate((value) => {
    (document.querySelector("iterbar-bar") as unknown as { evidence: boolean }).evidence = value;
  }, on);
  await mark(page, "an error on the page");

  // Sent on its own: the evidence is ready 5 s after Send while the screenshot is still held.
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("alone").click();
  await inBar(page, "[data-role=composer-text]").fill("Sent alone");
  const sentAt = await page.evaluate(() => Date.now());
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await page.waitForFunction((readyBy) => Date.now() > readyBy, sentAt + 6_500, { timeout: EVIDENCE_SEND_TIMEOUT_MS });
  expect(daemon.posts).toHaveLength(0);
  await setEvidence(false);
  await setEvidence(true);
  releaseAlone();
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(1);
  expect(daemon.posts[0]!.draft.text).toBe("Sent alone");
  expect(daemon.posts[0]!.draft.evidenceWindow).toBeNull();
  expect(daemon.posts[0]!.evidence).toBeNull();

  // Send all: the batch's evidence is ready (its line says attached) while the draft's screenshot is held.
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("batch").click();
  await inBar(page, "[data-role=composer-text]").fill("Sent in a batch");
  await inBar(page, "[data-role=composer-text]").press("Control+Enter");
  await expect(inBar(page, "[data-section=composer]")).toBeHidden();
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  await inBar(page, "[data-role=drafts-send]").click();
  await expect(inBar(page, ".draft [data-role=draft-evidence]")).toHaveText(/^Evidence: \d+ events? attached$/, { timeout: EVIDENCE_SEND_TIMEOUT_MS });
  expect(daemon.posts).toHaveLength(1);
  await setEvidence(false);
  await setEvidence(true);
  releaseBatch();
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(2);
  expect(daemon.posts[1]!.draft.text).toBe("Sent in a batch");
  expect(daemon.posts[1]!.draft.evidenceWindow).toBeNull();
  expect(daemon.posts[1]!.evidence).toBeNull();
});

test("the collectors run only while a bar that uses evidence is in the page, and restore what they patched", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  const patched = () => page.evaluate(() => ({
    fetch: !Function.prototype.toString.call(window.fetch).includes("[native code]"),
    console: !Function.prototype.toString.call(console.error).includes("[native code]"),
  }));
  expect(await patched()).toEqual({ fetch: false, console: false });

  // By default: no collectors, and the composer offers no evidence.
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.token });
  expect(await patched()).toEqual({ fetch: false, console: false });
  await inBar(page, "[data-role=comment]").click();
  await page.locator("main").click({ position: { x: 5, y: 5 } });
  await expect(inBar(page, "[data-role=composer-text]")).toBeVisible();
  await expect(inBar(page, "[data-role=composer-evidence-row]")).toBeHidden();
  await page.keyboard.press("Escape");

  await page.evaluate(() => {
    (document.querySelector("iterbar-bar") as unknown as { evidence: boolean }).evidence = true;
  });
  expect(await patched()).toEqual({ fetch: true, console: true });
  await page.evaluate(() => {
    (document.querySelector("iterbar-bar") as unknown as { evidence: boolean }).evidence = false;
  });
  expect(await patched()).toEqual({ fetch: false, console: false });

  // On, the bar's place in the document decides: removing it stops them, adding it back starts them again.
  await page.evaluate(() => {
    (document.querySelector("iterbar-bar") as unknown as { evidence: boolean }).evidence = true;
  });
  expect(await patched()).toEqual({ fetch: true, console: true });
  const mounted = await page.locator("iterbar-bar").elementHandle();
  await mounted.evaluate((bar) => bar.remove());
  expect(await patched()).toEqual({ fetch: false, console: false });
  await mounted.evaluate((bar) => document.body.append(bar));
  expect(await patched()).toEqual({ fetch: true, console: true });
});

test("on a page whose XMLHttpRequest send cannot be replaced, what the network collector had replaced is put back and the WebSocket collector records", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await routeSocket(page);
  await openFixture();
  await page.evaluate((html) => document.querySelector("main")!.insertAdjacentHTML("afterbegin", html), PAGE_HTML);
  // As on a locked-down page: catchfn replaces fetch and open before send.
  await page.evaluate(() => {
    const state = window as unknown as { originals: unknown[] };
    state.originals = [console.log, console.error, window.fetch, XMLHttpRequest.prototype.open];
    Object.defineProperty(XMLHttpRequest.prototype, "send", { value: XMLHttpRequest.prototype.send, writable: false, configurable: true });
  });
  const restored = () => page.evaluate(() => {
    const { originals } = window as unknown as { originals: unknown[] };
    return [console.log, console.error, window.fetch, XMLHttpRequest.prototype.open].map((now, index) => now === originals[index]);
  });

  await mountBar(page, { daemonUrl: daemon.url, token: daemon.token, evidence: true });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  // The console collector runs; what the network collector had replaced is put back.
  expect(await restored()).toEqual([false, false, true, true]);

  // The WebSocket and error collectors still record.
  await socketTraffic(page);
  await page.evaluate(() => window.dispatchEvent(new ErrorEvent("error", { message: "an uncaught error", error: new Error("an uncaught error") })));
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await inBar(page, "[data-role=composer-text]").fill("On a locked-down page");
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(1);
  const file = readEvidence(daemon.posts[0]!.evidence);
  expect(file.events).toEqual([
    expect.objectContaining({ kind: "websocket", type: "message", direction: "sent", url: SOCKET_URL }),
    expect.objectContaining({ kind: "error", message: MASKED }),
  ]);

  await page.evaluate(() => document.querySelector("iterbar-bar")!.remove());
  expect(await restored()).toEqual([true, true, true, true]);
});

test("turning evidence off and removing a draft's evidence update the tray in place: a draft being edited keeps its editor", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon);
  await inBar(page, "[data-role=comment]").click();
  for (const [testId, text] of [["first", "Being edited"], ["second", "Evidence removed"], ["third", "Evidence turned off"]] as const) {
    await page.getByTestId(testId).click();
    await inBar(page, "[data-role=composer-text]").fill(text);
    await inBar(page, "[data-role=composer-text]").press("Control+Enter");
    await expect(inBar(page, "[data-section=composer]")).toBeHidden();
  }
  await page.keyboard.press("Escape");
  await openPanel(page, "drafts");
  const rows = inBar(page, ".draft");
  const evidenceLine = (index: number) => rows.nth(index).locator("[data-role=draft-evidence]");
  await expect(rows.nth(1).locator("[data-role=draft-evidence-remove]")).toHaveCount(1);

  await rows.nth(0).locator("[data-role=draft-edit]").click();
  const editor = rows.nth(0).locator("[data-role=draft-text]");
  await editor.fill("Unsaved edit");
  await editor.evaluate((area) => {
    (area as HTMLTextAreaElement & { original?: boolean }).original = true;
    (area as HTMLTextAreaElement).setSelectionRange(2, 7);
  });
  const editorState = () => editor.evaluate((area) => {
    const textArea = area as HTMLTextAreaElement & { original?: boolean };
    return { original: textArea.original, value: textArea.value, start: textArea.selectionStart, end: textArea.selectionEnd };
  });
  const kept = { original: true, value: "Unsaved edit", start: 2, end: 7 };

  // Another draft's Remove evidence: that draft's line and button change, the editor stays.
  await rows.nth(1).locator("[data-role=draft-evidence-remove]").click();
  await expect(evidenceLine(1)).toHaveText("No evidence attached");
  await expect(rows.nth(1).locator("[data-role=draft-evidence-remove]")).toHaveCount(0);
  await expect(rows.nth(1).locator("[data-role=draft-remove]")).toBeFocused();
  expect(await editorState()).toEqual(kept);
  await expect(evidenceLine(2)).toContainText("Evidence attached when sent");

  // Evidence turned off: every other draft loses its evidence in place, the editor stays and keeps its focus.
  await editor.focus();
  await page.evaluate(() => {
    (document.querySelector("iterbar-bar") as unknown as { evidence: boolean }).evidence = false;
  });
  await expect(evidenceLine(2)).toHaveText("No evidence attached");
  await expect(rows.nth(2).locator("[data-role=draft-evidence-remove]")).toHaveCount(0);
  expect(await editorState()).toEqual(kept);
  await expect(editor).toBeFocused();
  // Saved, the edited draft shows it has no evidence either.
  await rows.nth(0).locator("[data-role=draft-save]").click();
  await expect(evidenceLine(0)).toHaveText("No evidence attached");
  await expect(rows.nth(0).locator("[data-role=draft-evidence-remove]")).toHaveCount(0);
});

test("the composer's count stops when the bar leaves the page with a comment being posted, and resumes on its return and when evidence is back on", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon);
  await mark(page, "before the comment");
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  // Unticked, so the post is not held for the window's last 5 s; the count is still refreshed.
  await inBar(page, "[data-role=composer-evidence]").uncheck();
  await inBar(page, "[data-role=composer-text]").fill("Posted while the bar leaves");

  // Counts the refreshes of the composer's count, even once the bar is out of the document.
  await page.evaluate(() => {
    const bar = document.querySelector("iterbar-bar")!;
    const scope = window as unknown as { bar: Element; refreshes: number };
    scope.bar = bar;
    scope.refreshes = 0;
    new MutationObserver(() => { scope.refreshes += 1; })
      .observe(bar.shadowRoot!.querySelector("[data-role=composer-evidence-count]")!, { childList: true, characterData: true, subtree: true });
  });
  const refreshes = () => page.evaluate(() => (window as unknown as { refreshes: number }).refreshes);
  const resetRefreshes = () => page.evaluate(() => { (window as unknown as { refreshes: number }).refreshes = 0; });
  await expect.poll(refreshes, { timeout: 3_000 }).toBeGreaterThan(0);

  let release = () => {};
  daemon.holdFeedback = new Promise((resolve) => {
    release = resolve;
  });
  daemon.failFeedback = 500;
  const posting = () => daemon.requests.filter((request) => request.method === "POST" && request.path === "/feedback").length;
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await expect.poll(posting, { timeout: 5_000 }).toBe(1);

  // The bar leaves while the comment is being posted: the composer stays for the answer, its count stops, also after
  // the post failed.
  await page.evaluate(() => (window as unknown as { bar: Element }).bar.remove());
  await resetRefreshes();
  daemon.holdFeedback = null;
  release();
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { bar: Element }).bar.shadowRoot!.querySelector("[data-role=composer-error]")!.textContent), { timeout: 5_000 }).not.toBe("");
  await page.waitForTimeout(2_500);
  expect(await refreshes()).toBe(0);

  // Back in the page with the composer still open, it counts again.
  daemon.failFeedback = null;
  await page.evaluate(() => document.body.append((window as unknown as { bar: Element }).bar));
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await expect.poll(refreshes, { timeout: 3_000 }).toBeGreaterThan(1);
  await inBar(page, "[data-role=composer-evidence]").check();
  await expect(inBar(page, "[data-role=composer-evidence-count]")).toHaveText("1 event in the last 30 s");

  // Evidence off hides the option; back on, the count is brought up to date and follows the page again.
  const setEvidence = (on: boolean) => page.evaluate((value) => {
    (document.querySelector("iterbar-bar") as unknown as { evidence: boolean }).evidence = value;
  }, on);
  await setEvidence(false);
  await expect(inBar(page, "[data-role=composer-evidence-row]")).toBeHidden();
  await setEvidence(true);
  await expect(inBar(page, "[data-role=composer-evidence-row]")).toBeVisible();
  await mark(page, "after evidence was back on");
  await expect(inBar(page, "[data-role=composer-evidence-count]")).toHaveText("2 events in the last 30 s");
});

test("on a page whose XMLHttpRequest throws when read, the bar still connects, the other collectors record and nothing stays patched", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await routeSocket(page);
  await openFixture();
  await page.evaluate((html) => document.querySelector("main")!.insertAdjacentHTML("afterbegin", html), PAGE_HTML);
  await page.evaluate(() => {
    const state = window as unknown as { originals: unknown[] };
    state.originals = [console.log, console.error, window.fetch];
    Object.defineProperty(window, "XMLHttpRequest", { configurable: true, get: () => { throw new Error("locked"); } });
  });
  const restored = () => page.evaluate(() => {
    const { originals } = window as unknown as { originals: unknown[] };
    return [console.log, console.error, window.fetch].map((now, index) => now === originals[index]);
  });

  await mountBar(page, { daemonUrl: daemon.url, token: daemon.token, evidence: true });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  // The network collector failed after replacing fetch, which is put back; the console and WebSocket collectors record.
  expect(await restored()).toEqual([false, false, true]);
  await mark(page, "not recorded");
  await socketTraffic(page);
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await expect(inBar(page, "[data-role=composer-evidence-count]")).toHaveText("1 event in the last 30 s");

  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector("iterbar-bar")!.remove());
  expect(await restored()).toEqual([true, true, true]);
});

test("console messages and page errors are attached masked, with numeric locations only; a failed request and WebSocket traffic are, without bodies or credentials", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await routeSocket(page);
  await page.route(`${fixtureServer.origin}/evidence-failed`, (route) => route.fulfill({ status: 500, contentType: "text/plain", body: "test-response-body" }));
  await open(page, openFixture, daemon);
  // Synthetic markers and obviously fake values, built in the page so no committed literal looks like a credential.
  await page.evaluate(async () => {
    const fake = (name: string) => ["test", name, "value"].join("-");
    console.log("signed in", { user: "ann", authorization: fake("authorization") });
    console.info("%s logged %o with %d", fake("format"), { nested: { deep: [fake("nested")] } }, 424242);
    console.error(`request failed: Bearer ${fake("bearer")}`, new Error(fake("logged-error")));
    window.dispatchEvent(new ErrorEvent("error", { message: `token=${fake("token")}`, error: new Error(`token=${fake("token")}`) }));
    // A rejection whose reason has the error event's own field names.
    void Promise.reject({ kind: "network", source: "error", message: fake("reason"), stack: "    at reason (x:7654321:8765432)", lineno: 7654321 });
    void Promise.reject(new TypeError(fake("rejected")));
    await fetch("/evidence-failed", { method: "POST", headers: { Authorization: `Bearer ${fake("header")}` }, body: fake("request-body") });
  });
  // An uncaught error thrown from a page script, with a stack and the script's URL, its query a marker. Its message
  // holds an address with a location-like suffix, and lines shaped like V8 frames: none of their numbers is a frame's.
  await page.route(`${fixtureServer.origin}/evidence-script.js*`, (route) => route.fulfill({
    contentType: "text/javascript",
    body: "setTimeout(function render() { throw new TypeError("
      + "'test-render-value test-user@example.test:7654322:8765433\\n    at test-fake (x:7654323:8765434)\\n    at x:7654324:8765435'"
      + "); }, 0);",
  }));
  await page.addScriptTag({ url: `${fixtureServer.origin}/evidence-script.js?marker=test-query-value` });
  await socketTraffic(page);

  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await inBar(page, "[data-role=composer-text]").fill("Masked evidence");
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(1);

  const text = daemon.posts[0]!.evidence!.toString("utf8");
  const file = readEvidence(daemon.posts[0]!.evidence);
  // Every console call, its level and argument count kept, each argument masked whole.
  const logged = file.events.filter((event) => event.kind === "console");
  expect(logged.map(({ level, args }) => [level, args])).toEqual([
    ["log", [MASKED, MASKED]],
    ["info", [MASKED, MASKED, MASKED, MASKED]],
    ["error", [MASKED, MASKED]],
  ]);
  for (const event of logged) expect(Object.keys(event).sort((a, b) => a.localeCompare(b))).toEqual(["args", "kind", "level", "schemaVersion", "seq", "timestamp"]);
  // Every page error: its message, name and value masked, its locations numeric.
  const errors = file.events.filter((event) => event.kind === "error");
  expect(errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: "error", message: MASKED, name: MASKED }),
    { schemaVersion: 1, kind: "error", seq: expect.any(Number), timestamp: expect.any(Number), source: "unhandledrejection", message: MASKED, value: MASKED },
    expect.objectContaining({ source: "unhandledrejection", message: MASKED, name: MASKED, stack: MASKED }),
  ]));
  expect(errors).toHaveLength(4);
  const uncaught = errors.find((event) => event.filename !== undefined);
  expect(uncaught).toMatchObject({ source: "error", message: MASKED, name: MASKED, filename: MASKED, lineno: expect.any(Number), colno: expect.any(Number) });
  // Chromium writes V8 stacks, which are masked whole: only the error event's lineno and colno locate the throw.
  for (const event of errors) {
    for (const field of ["message", "name", "value", "filename", "stack"] as const) if (field in event) expect(event[field]).toBe(MASKED);
  }
  // No number the page wrote is kept: the locations are the browser's own.
  for (const event of errors) {
    const locations = [event.lineno, event.colno, ...(event.stack ?? "").split(/[\n:]/).filter((part) => /^\d+$/.test(part)).map(Number)];
    for (const planted of [7654321, 8765432, 7654322, 8765433, 7654323, 8765434, 7654324, 8765435]) expect(locations).not.toContain(planted);
  }

  expect(file.events.filter((event) => event.kind === "network" && event.url?.endsWith("/evidence-failed"))).toHaveLength(1);
  expect(file.events.filter((event) => event.kind === "websocket" && event.url?.includes("/evidence-socket")))
    .toEqual([expect.objectContaining({ type: "message", direction: "sent", size: "hello".length })]);
  expect(daemon.posts[0]!.draft.evidenceWindow!.eventCount).toBe(file.events.length);
  expect(text).not.toMatch(/test-[a-z-]+-value|test-response-body|test-user|signed in|hello|evidence-script/);
  // The console and error events without their times and capture order, which hold digits of their own: nothing of the
  // page's text, numbers or URL, which appears only as the requests' own.
  const untimed = (event: object) => Object.fromEntries(Object.entries(event).filter(([key]) => key !== "seq" && key !== "timestamp"));
  const pageText = JSON.stringify([...logged, ...errors].map(untimed));
  expect(pageText).not.toMatch(/logged|ann|424242|765432|876543|TypeError|render|at |example|@/);
  expect(pageText).not.toContain(fixtureServer.origin);
});

test("every Chromium stack is masked whole, however its name and message changed after it was written", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon);
  await page.evaluate(() => {
    const planted = "    at test-leak (x:7654321:8765432)";
    const reject = (reason: Error) => {
      const promise = Promise.reject(reason);
      promise.catch(() => {});
      window.dispatchEvent(new PromiseRejectionEvent("unhandledrejection", { promise, reason }));
    };
    // Each stack is written when first read, then the error's message or name is shortened to a line prefix of the
    // header it was written from: the stack is then byte-identical to a genuine one with the shortened fields.
    const shortened = new Error(`test-value\n${planted}`);
    void shortened.stack;
    shortened.message = "test-value";
    reject(shortened);
    const renamed = new Error("test-value");
    renamed.name = `Error\n${planted}`;
    void renamed.stack;
    renamed.name = "Error";
    reject(renamed);
    // An error event whose message is not the error's own: the browser's error event carries the page's message.
    window.dispatchEvent(new ErrorEvent("error", { message: "Uncaught Error: test-value", error: new Error(`test-value\n${planted}`) }));
    window.dispatchEvent(new ErrorEvent("error", { message: "test-other", error: new Error(`test-value\n${planted}`) }));
    // A frame whose closing parenthesis ends no group its opening one starts, and a line that is no frame.
    const unbalanced = new Error("test-value");
    unbalanced.stack = "Error: test-value\n    at test-sample (filename):7654322:8765433)\n    test-word@ x:7654323:8765434";
    reject(unbalanced);
    // And an untouched error, whose frames are the browser's own <anonymous> ones.
    reject(new Error(`test-value\n${planted}`));
  });

  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await inBar(page, "[data-role=composer-text]").fill("Chromium stacks");
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(1);
  const events = readEvidence(daemon.posts[0]!.evidence).events;
  const errors = events.filter((event) => event.kind === "error");
  expect(errors.map(({ source }) => source)).toEqual(["unhandledrejection", "unhandledrejection", "error", "error", "unhandledrejection", "unhandledrejection"]);
  expect(errors.map(({ stack }) => stack)).toEqual(Array.from({ length: 6 }, () => MASKED));
  for (const event of errors) {
    const locations = [event.lineno, event.colno];
    for (const planted of [7654321, 8765432, 7654322, 8765433, 7654323, 8765434]) expect(locations).not.toContain(planted);
  }
  expect(daemon.posts[0]!.evidence!.toString("utf8")).not.toMatch(/test-|filename|anonymous/);
  // The planted numbers are looked for only in the console and error events without their times and capture order: the
  // rest of the attachment holds digits of its own (times, window bounds, request durations).
  const untimed = (event: object) => Object.fromEntries(Object.entries(event).filter(([key]) => key !== "seq" && key !== "timestamp"));
  const pageText = JSON.stringify(events.filter((event) => event.kind === "error" || event.kind === "console").map(untimed));
  expect(pageText).not.toMatch(/765432|876543/);
});

test("recording console calls runs none of the page's getters or proxies, and long malformed stacks are recorded in bounded time", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  // The browser's own console formats and previews what it is given, which may read it: replaced, before the bar loads,
  // by functions that read nothing, so a read can only be the recorder's.
  await page.addInitScript(() => {
    console.log = function log() {};
    console.error = function error() {};
  });
  await open(page, openFixture, daemon);
  const { reads, stackMs } = await page.evaluate(() => {
    const state = { reads: 0 };
    (window as unknown as { getterReads: typeof state }).getterReads = state;
    const read = () => {
      state.reads += 1;
      return "test-getter-value";
    };
    const watched = { get secret() { return read(); }, toJSON: read, toString: read, valueOf: read };
    const proxied = new Proxy({}, {
      get: read,
      has: () => Boolean(read()) && false,
      ownKeys: () => [read()].slice(1),
      getOwnPropertyDescriptor: () => void read(),
    });
    console.log(watched, proxied, [watched]);
    console.error("%o %s", proxied, watched);
    // Stacks of 10 KB shaped to make a quadratic scan slow (catchfn 0.1.1 took over 150 ms on one): each is recorded as
    // the page dispatches its rejection, so the dispatches take as long as recording them.
    const shapes = [`Error: x\n    at http://x/${")".repeat(10_000)}`, `Error: ${"a".repeat(10_000)}`, `Error\n${"    at x (y:1:2\n".repeat(700)}`];
    const started = performance.now();
    for (let round = 0; round < 10; round += 1) {
      for (const stack of shapes) {
        const reason = new Error("test-slow-stack-value");
        reason.stack = stack;
        const promise = Promise.reject(reason);
        promise.catch(() => {});
        window.dispatchEvent(new PromiseRejectionEvent("unhandledrejection", { promise, reason }));
      }
    }
    return { reads: state.reads, stackMs: performance.now() - started };
  });
  expect(reads).toBe(0);
  // Linear recording takes a few milliseconds for all 30; a quadratic one takes seconds.
  expect(stackMs).toBeLessThan(1_000);

  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await inBar(page, "[data-role=composer-text]").fill("Getters and stacks");
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(1);
  const file = readEvidence(daemon.posts[0]!.evidence);
  expect(file.events.filter((event) => event.kind === "console").map(({ level, args }) => [level, args])).toEqual([
    ["log", [MASKED, MASKED, MASKED]],
    ["error", [MASKED, MASKED, MASKED]],
  ]);
  const slow = file.events.filter((event) => event.kind === "error");
  expect(slow).toHaveLength(30);
  for (const event of slow) expect(event).toMatchObject({ source: "unhandledrejection", message: MASKED, name: MASKED });
  expect(daemon.posts[0]!.evidence!.toString("utf8")).not.toMatch(/test-[a-z-]+-value/);
  // Nor did counting, showing or attaching the events read them.
  expect(await page.evaluate(() => (window as unknown as { getterReads: { reads: number } }).getterReads.reads)).toBe(0);
});

test("recording page errors and rejections runs none of the page's getters, proxy traps or diagnostic accessors", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  await open(page, openFixture, daemon);
  const reads = await page.evaluate(() => {
    const state = { reads: 0 };
    (window as unknown as { getterReads: typeof state }).getterReads = state;
    const read = () => {
      state.reads += 1;
      return "test-getter-value";
    };
    const traps = Object.fromEntries(["get", "has", "ownKeys", "getOwnPropertyDescriptor", "getPrototypeOf"].map((trap) => [trap, () => {
      read();
      throw new Error("test-trap-value");
    }]));
    // Errors whose diagnostic fields are the page's own accessors.
    const watchedError = (Type: ErrorConstructor) => {
      const error = new Type("test-error-value");
      for (const field of ["name", "message", "stack"]) Object.defineProperty(error, field, { configurable: true, enumerable: true, get: read });
      return error;
    };
    const reject = (reason: unknown) => {
      const promise = Promise.reject(reason);
      promise.catch(() => {});
      window.dispatchEvent(new PromiseRejectionEvent("unhandledrejection", { promise, reason }));
    };
    // Logged right before the errors: the errors take their capture order after it, from the same sequence.
    console.info("test-order-value");
    // A rejection whose reason is no error, with an enumerable getter, conversions and a JSON form that read.
    reject({ get secret() { return read(); }, toJSON: read, toString: read, valueOf: read });
    reject(new Proxy({}, traps));
    reject(watchedError(TypeError));
    window.dispatchEvent(new ErrorEvent("error", { message: "test-message-value", error: watchedError(Error), lineno: 3, colno: 4 }));
    window.dispatchEvent(new ErrorEvent("error", { message: "test-message-value", error: new Proxy({}, traps) }));
    return state.reads;
  });
  expect(reads).toBe(0);

  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await inBar(page, "[data-role=composer-text]").fill("Error getters");
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(1);
  const events = readEvidence(daemon.posts[0]!.evidence).events;
  const errors = events.filter((event) => event.kind === "error");
  const logged = events.find((event) => event.kind === "console" && event.level === "info");
  expect(errors.every((event) => event.seq > logged!.seq && events.indexOf(event) > events.indexOf(logged!))).toBe(true);
  const untimed = (event: object) => Object.fromEntries(Object.entries(event).filter(([key]) => key !== "seq" && key !== "timestamp"));
  expect(errors.map(untimed)).toEqual([
    { schemaVersion: 1, kind: "error", source: "unhandledrejection", message: MASKED, value: MASKED },
    { schemaVersion: 1, kind: "error", source: "unhandledrejection", message: MASKED, value: MASKED },
    { schemaVersion: 1, kind: "error", source: "unhandledrejection", message: MASKED, name: MASKED, stack: MASKED },
    { schemaVersion: 1, kind: "error", source: "error", message: MASKED, name: MASKED, stack: MASKED, lineno: 3, colno: 4 },
    // An error event made without a location has the browser's default 0 for each.
    { schemaVersion: 1, kind: "error", source: "error", message: MASKED, value: MASKED, lineno: 0, colno: 0 },
  ]);
  expect(daemon.posts[0]!.evidence!.toString("utf8")).not.toMatch(/test-[a-z-]+-value/);
  // Nor did counting, showing or attaching the events read them.
  expect(await page.evaluate(() => (window as unknown as { getterReads: { reads: number } }).getterReads.reads)).toBe(0);
});

test("on a page whose XMLHttpRequest throws when read before the bar loads, the bar mounts and posts a comment without evidence", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin);
  // Installed before any of the page's scripts, so catchfn finds it when it loads.
  await page.addInitScript(() => {
    Object.defineProperty(window, "XMLHttpRequest", { configurable: true, get: () => { throw new Error("locked"); } });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await open(page, openFixture, daemon);

  await mark(page, "not recorded");
  await inBar(page, "[data-role=comment]").click();
  await page.getByTestId("first").click();
  await expect(inBar(page, "[data-role=composer-evidence-count]")).toHaveText("0 events in the last 30 s");
  await inBar(page, "[data-role=composer-text]").fill("Without collectors");
  await inBar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
  await expect.poll(() => daemon.posts.length, { timeout: EVIDENCE_SEND_TIMEOUT_MS }).toBe(1);
  expect(daemon.posts[0]!.draft.text).toBe("Without collectors");
  expect(readEvidence(daemon.posts[0]!.evidence).events).toEqual([]);
  expect(errors).toEqual([]);
});
