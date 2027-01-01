import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type RunningDaemon } from "@iterbar/cli/daemon";
import { attachmentFileName, bearerAuthorization, feedbackEventKey, SCHEMA_VERSION, type Feedback } from "@iterbar/core";
import { attachmentsDirectoryPath, feedbackRecordPath } from "@iterbar/core/node";
import { expect, inBar, mountBar, openPanel, PRICING, registerSlots, test } from "./support/fixtures.js";
import { pngSize } from "./support/png.js";

// The bar against the real daemon from iterbar: its token check, origin allow-list, CORS preflights and
// WebSocket subprotocols, as Chromium enforces them. The test plays the agent with Node.js fetch.

let root: string;
let daemon: RunningDaemon;

test.beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "iterbar-bar-")));
  daemon = await startDaemon({ projectRoot: root });
});

test.afterEach(async () => {
  await daemon.close();
  await rm(root, { recursive: true, force: true });
});

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { authorization: bearerAuthorization(daemon.info.token) };
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${daemon.url}${path}`, { method, headers, body: payload });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return (response.status === 204 ? undefined : await response.json()) as T;
}

test("keeps Chat hidden with chat off, before opening the inbox and after reloading", async ({ page, openFixture, fixtureServer }) => {
  await call("POST", "/origins", { schemaVersion: SCHEMA_VERSION, origins: [fixtureServer.origin] });
  const chat = inBar(page, "[data-role=chat-toggle]");
  for (const load of [1, 2]) {
    const features = page.waitForResponse(`${daemon.url}/info?features=1`);
    await openFixture();
    await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });
    expect((await features).ok()).toBe(true);
    await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
    await expect.soft(chat, `toolbar on load ${load}`).toBeHidden();
  }
  await openPanel(page, "variants");
  await expect.soft(chat, "Variants open").toBeHidden();
  await openPanel(page, "settings");
  await expect.soft(chat, "Settings open").toBeHidden();
});

test("shows Chat with chat on and does not restore an open Chat sheet after switching off", async ({ page, openFixture, fixtureServer }) => {
  await daemon.close();
  daemon = await startDaemon({ projectRoot: root, agentChat: true });
  await call("POST", "/origins", { schemaVersion: SCHEMA_VERSION, origins: [fixtureServer.origin] });
  await openFixture();
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });

  const chat = inBar(page, "[data-role=chat-toggle]");
  const sheet = inBar(page, "[data-section=chat]");
  await expect(chat).toBeVisible();
  await chat.click();
  await expect(sheet).toBeVisible();
  await openFixture();
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });
  await expect(sheet).toBeVisible();

  await daemon.close();
  daemon = await startDaemon({ projectRoot: root });
  await call("POST", "/origins", { schemaVersion: SCHEMA_VERSION, origins: [fixtureServer.origin] });
  const features = page.waitForResponse(`${daemon.url}/info?features=1`);
  await openFixture();
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });
  expect((await features).ok()).toBe(true);
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await expect.soft(sheet).toBeHidden();
  await expect.soft(chat).toBeHidden();
  await expect.soft(inBar(page, "[data-role=agent-notice]")).not.toContainText("Restart the dev server");

  await daemon.close();
  daemon = await startDaemon({ projectRoot: root, agentChat: true });
  await call("POST", "/origins", { schemaVersion: SCHEMA_VERSION, origins: [fixtureServer.origin] });
  await openFixture();
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });
  await expect(chat).toBeVisible();
  await expect(sheet).toBeVisible();
});

test("focus returns to the toolbar when the focused Chat button or sheet disappears", async ({ page, openFixture, fixtureServer }) => {
  await openFixture();
  const chat = inBar(page, "[data-role=chat-toggle]");
  const logo = inBar(page, "[data-role=logo]");
  const sheet = inBar(page, "[data-section=chat]");
  for (const where of ["button", "composer"]) {
    await daemon.close();
    daemon = await startDaemon({ projectRoot: root, agentChat: true });
    await call("POST", "/origins", { schemaVersion: SCHEMA_VERSION, origins: [fixtureServer.origin] });
    await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });
    await expect(chat).toBeVisible();
    if (where === "composer") await chat.click();
    const focused = where === "button" ? chat : sheet.locator("devroll-chat [data-role=text]");
    await focused.focus();
    await expect(focused).toBeFocused();

    await daemon.close();
    daemon = await startDaemon({ projectRoot: root });
    await call("POST", "/origins", { schemaVersion: SCHEMA_VERSION, origins: [fixtureServer.origin] });
    await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });
    await expect(chat).toBeHidden();
    await expect(sheet).toBeHidden();
    await expect.soft(logo, `focus after hiding the ${where}`).toBeFocused();
  }
});

test("connects once its origin is registered, reports slots and follows an agent's work live", async ({ page, openFixture, fixtureServer }) => {
  await openFixture("/shop?iterbar=pricing:v2");
  await registerSlots(page, [PRICING]);
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });

  // The daemon refuses pages from origins nobody registered; the bar keeps retrying.
  await expect(inBar(page, "[data-role=status]")).toHaveText("Reconnecting…");
  await expect(inBar(page, "[data-role=status-detail]")).toContainText("is this origin registered?");

  await call("POST", "/origins", { schemaVersion: SCHEMA_VERSION, origins: [fixtureServer.origin] });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 10_000 });

  await expect.poll(async () => (await call<{ pages: unknown[] }>("GET", "/slots")).pages).toEqual([
    expect.objectContaining({
      pageUrl: `${fixtureServer.origin}/shop`,
      slots: [{ slot: "pricing", variants: ["v1", "v2", "v3"], defaultVariant: "v1", activeVariant: "v2", mounts: 1 }],
    }),
  ]);

  const form = new FormData();
  form.append("feedback", JSON.stringify({
    schemaVersion: SCHEMA_VERSION, kind: "comment", text: "The price is unreadable", pageUrl: `${fixtureServer.origin}/shop`,
    target: null, activeVariants: [{ slot: "pricing", variant: "v2" }], screenshotUnavailableReason: null, evidenceWindow: null,
  }));
  const created = await call<Feedback>("POST", "/feedback", form);
  const thread = inBar(page, `[data-feedback-id="${created.id}"]`);
  await expect(thread.locator(".thread-text")).toHaveText("The price is unreadable");
  await expect(thread.locator(".badge")).toHaveText("Sent");

  await call("POST", "/delivery/delivered", {
    schemaVersion: SCHEMA_VERSION,
    events: [{ feedbackId: created.id, key: feedbackEventKey(created.id) }],
    deliveredTo: "Test agent",
  });
  await expect(thread.locator(".badge")).toHaveText("Seen");

  await call("POST", `/feedback/${created.id}/status`, { schemaVersion: SCHEMA_VERSION, status: "working" });
  await expect(thread.locator(".badge")).toHaveText("Working");
  await call("POST", `/feedback/${created.id}/replies`, {
    schemaVersion: SCHEMA_VERSION, author: { kind: "agent", name: "Codex" }, text: "Raised the contrast.",
  });
  await call("POST", `/feedback/${created.id}/status`, { schemaVersion: SCHEMA_VERSION, status: "done" });
  await expect(thread.locator(".badge")).toHaveText("Done");
  await expect(thread.locator(".thread-count")).toHaveText("1 reply");
  await openPanel(page, "inbox");
  await thread.locator("summary").click();
  await expect(thread.locator(".reply")).toHaveText("Agent (Codex)Raised the contrast.");

  // Switching a variant reaches the daemon too.
  await openPanel(page, "variants");
  await inBar(page, "[data-variant=v3]").click();
  await expect.poll(async () => {
    const { pages } = await call<{ pages: { slots: { activeVariant: string }[] }[] }>("GET", "/slots");
    return pages[0]?.slots[0]?.activeVariant;
  }).toBe("v3");
});

test("sends a picked element's comment with its screenshot, which the store keeps and the bar shows as a thread", async ({ page, openFixture, fixtureServer }) => {
  await call("POST", "/origins", { schemaVersion: SCHEMA_VERSION, origins: [fixtureServer.origin] });
  await openFixture("/shop?iterbar=pricing:v2");
  await registerSlots(page, [PRICING]);
  await page.evaluate(() => {
    const heading = document.querySelector("#page-heading")!;
    heading.setAttribute("data-iterbar-src", "src/Shop.tsx:3:7");
    heading.setAttribute("style", "width: 320px; height: 40px; margin: 0; overflow: hidden");
  });
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 10_000 });

  await inBar(page, "[data-role=comment]").click();
  await page.locator("#page-heading").click();
  await inBar(page, "[data-role=composer-text]").fill("Make the heading friendlier");
  await inBar(page, "[data-role=composer-send]").click();

  // The bar shows the new thread, and comment mode ends.
  const thread = inBar(page, ".thread");
  await expect(thread.locator(".thread-text")).toHaveText("Make the heading friendlier");
  await expect(thread.locator(".badge")).toHaveText("Sent");
  await expect(inBar(page, "[data-role=comment]")).toHaveAttribute("aria-pressed", "false");
  const id = await thread.getAttribute("data-feedback-id");

  // The daemon stored it, as agents will read it.
  const { items } = await call<{ items: Feedback[] }>("GET", "/feedback");
  expect(items).toHaveLength(1);
  const stored = items[0]!;
  expect(stored).toMatchObject({
    id,
    kind: "comment",
    text: "Make the heading friendlier",
    pageUrl: `${fixtureServer.origin}/shop`,
    status: "open",
    activeVariants: [{ slot: "pricing", variant: "v2" }],
    screenshotUnavailableReason: null,
    target: {
      selector: "#page-heading",
      textExcerpt: "Fixture page",
      boundingBox: { x: expect.any(Number), y: expect.any(Number), width: 320, height: 40 },
      sourceLocation: { path: "src/Shop.tsx", line: 3, column: 7 },
    },
    screenshot: { kind: "screenshot", mediaType: "image/png" },
  });

  // The record and the PNG are on disk in the project's store.
  const record = JSON.parse(await readFile(feedbackRecordPath(root, stored.id), "utf8")) as Feedback;
  expect(record).toEqual(stored);
  const png = await readFile(`${attachmentsDirectoryPath(root, stored.id)}/${attachmentFileName(stored.screenshot!)}`);
  expect(png.byteLength).toBe(stored.screenshot!.byteLength);
  expect(pngSize(png)).toEqual({ width: 320, height: 40 });
});

test("shows a rejected token from the real daemon", async ({ page, openFixture, fixtureServer }) => {
  await call("POST", "/origins", { schemaVersion: SCHEMA_VERSION, origins: [fixtureServer.origin] });
  await openFixture();
  await mountBar(page, { daemonUrl: daemon.url, token: "f".repeat(64) });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Token rejected");
});
