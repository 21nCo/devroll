import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type RunningDaemon } from "@iterbar/cli/daemon";
import { bearerAuthorization, SCHEMA_VERSION, type Feedback } from "@iterbar/core";
import { feedbackRecordPath } from "@iterbar/core/node";
import type { Page } from "@playwright/test";
import { fakeDaemon } from "./support/fake-daemon.js";
import { expect, HERO, inBar, mountBar, openPanel, PRICING, registerSlots, test } from "./support/fixtures.js";

// Choosing a slot's winner from the bar, against the real daemon from iterbar: the choice is stored as a
// choose_variant record, which the agent reads to collapse the slot.

let root: string;
let daemon: RunningDaemon;

test.beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "iterbar-choose-")));
  daemon = await startDaemon({ projectRoot: root });
});

test.afterEach(async () => {
  await daemon.close();
  await rm(root, { recursive: true, force: true });
});

async function listFeedback(): Promise<Feedback[]> {
  const response = await fetch(`${daemon.url}/feedback`, { headers: { authorization: bearerAuthorization(daemon.info.token) } });
  if (!response.ok) throw new Error(`GET /feedback: ${response.status}`);
  return ((await response.json()) as { items: Feedback[] }).items;
}

async function registerOrigin(origin: string): Promise<void> {
  const response = await fetch(`${daemon.url}/origins`, {
    method: "POST",
    headers: { authorization: bearerAuthorization(daemon.info.token), "content-type": "application/json" },
    body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, origins: [origin] }),
  });
  if (!response.ok) throw new Error(`POST /origins: ${response.status}`);
}

test("choosing the shown variant as the winner creates a choose_variant record the agent can read", async ({ page, openFixture, fixtureServer }) => {
  await registerOrigin(fixtureServer.origin);
  await openFixture("/shop?iterbar=hero:b");
  await registerSlots(page, [PRICING, HERO]);
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 10_000 });
  await openPanel(page, "variants");

  // The winner is the variant shown: switch to v3, then choose it.
  await inBar(page, "[data-variant=v3]").click();
  const choose = inBar(page, "[data-role=choose-winner]");
  await expect(choose).toHaveText("Choose v3 as the winner");
  await choose.click();
  await expect(inBar(page, "[data-role=choose-question]")).toHaveText("Keep v3 of pricing? Your agent deletes the other 2 variants.");
  await expect(inBar(page, "[data-role=choose-note]")).toBeFocused();
  await inBar(page, "[data-role=choose-note]").fill("The cards read best");
  await inBar(page, "[data-role=choose-send]").click();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText(sent("pricing", "v3"));
  await expect(choose).toBeFocused();

  const items = await listFeedback();
  expect(items).toHaveLength(1);
  const stored = items[0]!;
  expect(stored).toMatchObject({
    kind: "choose_variant",
    choice: { slot: "pricing", variant: "v3" },
    text: "The cards read best",
    pageUrl: `${fixtureServer.origin}/shop`,
    target: null,
    status: "open",
    screenshot: null,
    evidence: null,
  });
  expect(stored.activeVariants).toEqual(expect.arrayContaining([{ slot: "pricing", variant: "v3" }, { slot: "hero", variant: "b" }]));
  // On disk in the project's store, as the MCP server reads it.
  expect(JSON.parse(await readFile(feedbackRecordPath(root, stored.id), "utf8"))).toEqual(stored);

  // The inbox shows the choice as a thread.
  await openPanel(page, "inbox");
  await expect(inBar(page, `[data-feedback-id="${stored.id}"] .thread-text`)).toHaveText("Chose pricing: v3. The cards read best");
});

test("the chooser's empty status regions stay in the accessibility tree, so what is written into them is announced", async ({ page, openFixture, fixtureServer }) => {
  await registerOrigin(fixtureServer.origin);
  await openFixture("/shop");
  await registerSlots(page, [PRICING]);
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 10_000 });
  await openPanel(page, "variants");

  // Nothing sent yet: both live regions are empty, take no space, and are still exposed as status regions.
  for (const role of ["choose-status", "choose-uncertain"]) {
    const region = inBar(page, `[data-role=${role}]`);
    await expect(region).toBeEmpty();
    await expect(region).toMatchAriaSnapshot("- status");
    expect((await region.boundingBox())?.height).toBeLessThanOrEqual(1);
  }
  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-send]").click();
  await expect(inBar(page, "[data-role=choose-status]")).toMatchAriaSnapshot(`- status: "${sent("pricing", "v1")}"`);
});

test("cancelling sends nothing, and a slot with one variant offers no choice", async ({ page, openFixture, fixtureServer }) => {
  await registerOrigin(fixtureServer.origin);
  await openFixture();
  await registerSlots(page, [PRICING, { slot: "solo", variants: ["only"], defaultVariant: "only" }]);
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.info.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 10_000 });
  await openPanel(page, "variants");

  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-cancel]").click();
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeHidden();
  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-note]").press("Escape");
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeHidden();
  await expect(inBar(page, "[data-role=choose-winner]")).toBeFocused();

  await inBar(page, "[data-role=slot-select]").selectOption("solo");
  await expect(inBar(page, "[data-role=choose]")).toBeHidden();
  expect(await listFeedback()).toEqual([]);
});

test("without a daemon, says why the choice was not sent and keeps it open", async ({ page, openFixture }) => {
  await openFixture();
  await registerSlots(page, [PRICING]);
  await mountBar(page);
  await openPanel(page, "variants");
  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-send]").click();
  await expect(inBar(page, "[data-role=choose-status]")).toContainText("Your choice of v1 for pricing was not sent: Choosing a winner needs the Iterbar daemon");
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeVisible();
});

test("showing another slot during a send withdraws the confirmation: a refusal does not turn it into a choice for that slot", async ({ page, openFixture, fixtureServer }) => {
  const fake = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await registerSlots(page, [PRICING, HERO]);
  await mountBar(page, { daemonUrl: fake.url, token: fake.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await openPanel(page, "variants");

  let release!: () => void;
  fake.holdFeedback = new Promise((resolve) => { release = resolve; });
  fake.failFeedback = 409;
  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-note]").fill("About pricing");
  await inBar(page, "[data-role=choose-send]").click();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText("Sending…");
  await inBar(page, "[data-role=slot-select]").selectOption("hero");
  release();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText("Your choice of v1 for pricing was not sent: The daemon refused it (409): The store is locked");
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeHidden();
  await expect(inBar(page, "[data-role=choose-winner]")).toHaveText("Choose a as the winner");

  // The other slot's winner needs its own confirmation, which starts without the first one's note.
  fake.holdFeedback = null;
  fake.failFeedback = null;
  await inBar(page, "[data-role=choose-winner]").click();
  await expect(inBar(page, "[data-role=choose-question]")).toHaveText("Keep a of hero? Your agent deletes the other 1 variant.");
  await expect(inBar(page, "[data-role=choose-note]")).toHaveValue("");
  await inBar(page, "[data-role=choose-send]").click();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText(sent("hero", "a"));
  expect(fake.requests.filter((request) => request.method === "POST" && request.path === "/feedback")).toHaveLength(2);
  expect(fake.posts.map((post) => post.draft)).toEqual([expect.objectContaining({ kind: "choose_variant", choice: { slot: "hero", variant: "a" }, text: "" })]);
});

test("showing another slot and coming back during a send still withdraws the confirmation once the refusal arrives", async ({ page, openFixture, fixtureServer }) => {
  const fake = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await registerSlots(page, [PRICING, HERO]);
  await mountBar(page, { daemonUrl: fake.url, token: fake.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await openPanel(page, "variants");

  let release!: () => void;
  fake.holdFeedback = new Promise((resolve) => { release = resolve; });
  fake.failFeedback = 409;
  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-note]").fill("About pricing");
  await inBar(page, "[data-role=choose-send]").click();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText("Sending…");
  await inBar(page, "[data-role=slot-select]").selectOption("hero");
  await inBar(page, "[data-role=slot-select]").selectOption("pricing");
  release();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText("Your choice of v1 for pricing was not sent: The daemon refused it (409): The store is locked");
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeHidden();
  await expect(inBar(page, "[data-role=choose-note]")).toHaveValue("");
  expect(fake.posts).toEqual([]);
});

test("navigating to another page withdraws an open confirmation, so no choice is filed under the new page", async ({ page, openFixture, fixtureServer }) => {
  const fake = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await registerSlots(page, [PRICING]);
  await mountBar(page, { daemonUrl: fake.url, token: fake.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await openPanel(page, "variants");

  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-note]").fill("For the first page");
  // A single-page app's route change that keeps a slot of the same name and variants.
  await page.evaluate(() => history.pushState({}, "", "/another-route"));
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeHidden();
  await expect(inBar(page, "[data-role=choose-winner]")).toBeVisible();
  expect(fake.posts).toEqual([]);

  // A fresh confirmation on the new page files the choice under it.
  await inBar(page, "[data-role=choose-winner]").click();
  await expect(inBar(page, "[data-role=choose-note]")).toHaveValue("");
  await inBar(page, "[data-role=choose-send]").click();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText(sent("pricing", "v1"));
  expect(fake.posts.map((post) => post.draft)).toEqual([
    expect.objectContaining({ kind: "choose_variant", choice: { slot: "pricing", variant: "v1" }, pageUrl: expect.stringMatching(/\/another-route$/) }),
  ]);
});

test("a hash route change withdraws an open confirmation: the filed page drops the fragment, so it may be another element", async ({ page, openFixture, fixtureServer }) => {
  const fake = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await registerSlots(page, [PRICING]);
  await mountBar(page, { daemonUrl: fake.url, token: fake.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await openPanel(page, "variants");

  await page.evaluate(() => { location.hash = "#/a"; });
  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-note]").fill("For route a");
  // Route b renders a slot of the same name and variants, filed under the same fragment-free page.
  await page.evaluate(() => { location.hash = "#/b"; });
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeHidden();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText("The page changed since you chose v1 for pricing; nothing was sent. Choose again.");
  expect(fake.posts).toEqual([]);
});

test("a choice that gets no clear answer may be stored: the bar says so and asks for a fresh confirmation", async ({ page, openFixture, fixtureServer }) => {
  const fake = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await registerSlots(page, [PRICING]);
  await mountBar(page, { daemonUrl: fake.url, token: fake.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await openPanel(page, "variants");

  fake.dropFeedbackAnswer = true;
  await inBar(page, "[data-role=choose-winner]").click();
  // The confirmation keeps the variant it asked about while the page shows another.
  await inBar(page, "[data-variant=v2]").click();
  await expect(inBar(page, "[data-role=choose-question]")).toHaveText("Keep v1 of pricing? Your agent deletes the other 2 variants.");
  await inBar(page, "[data-role=choose-send]").click();
  await expect(inBar(page, "[data-role=choose-uncertain]")).toHaveText(
    "Your choice of v1 for pricing may already be stored: the daemon gave no clear answer. Check the inbox before choosing again.Dismiss");
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeHidden();
  await expect(inBar(page, "[data-role=choose-winner]")).toHaveText("Choose v2 as the winner");
  expect(fake.posts.map((post) => post.draft)).toEqual([expect.objectContaining({ kind: "choose_variant", choice: { slot: "pricing", variant: "v1" } })]);

  // A later choice for the slot that is sent does not replace the unclear one: if both were filed, the agent applies
  // neither and asks for a fresh choice, so the notice stays and the message promises nothing.
  fake.dropFeedbackAnswer = false;
  await inBar(page, "[data-role=choose-winner]").click();
  await expect(inBar(page, "[data-role=choose-uncertain-text]")).toBeVisible();
  await inBar(page, "[data-role=choose-send]").click();
  await expect(inBar(page, "[data-role=choose-status]")).toMatchAriaSnapshot(`- status: "${sent("pricing", "v2")}"`);
  await expect(inBar(page, "[data-role=choose-uncertain-text]")).toHaveText(
    "Your choice of v1 for pricing may already be stored: the daemon gave no clear answer. Check the inbox before choosing again.");
});

test("the notice of a choice that may be stored stays through another slot, a slot with one variant and the next confirmation, until dismissed", async ({ page, openFixture, fixtureServer }) => {
  const fake = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await registerSlots(page, [PRICING]);
  await mountHero(page, ["a", "b"]);
  await mountBar(page, { daemonUrl: fake.url, token: fake.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await openPanel(page, "variants");

  const notice = inBar(page, "[data-role=choose-uncertain-text]");
  const text = "Your choice of a for hero may already be stored: the daemon gave no clear answer. Check the inbox before choosing again.";
  fake.dropFeedbackAnswer = true;
  await inBar(page, "[data-role=slot-select]").selectOption("hero");
  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-send]").click();
  await expect(notice).toHaveText(text);

  await inBar(page, "[data-role=slot-select]").selectOption("pricing");
  await expect(inBar(page, "[data-role=choose-winner]")).toHaveText("Choose v1 as the winner");
  await inBar(page, "[data-role=slot-select]").selectOption("hero");
  await expect(notice).toHaveText(text);

  // Hero down to one variant has nothing to choose: the start button goes, the notice stays.
  await mountHero(page, ["a"]);
  await expect(inBar(page, "[data-role=choose-winner]")).toBeHidden();
  await expect(notice).toBeVisible();
  await expect(notice).toHaveText(text);
  await mountHero(page, ["a", "b"]);
  await expect(inBar(page, "[data-role=choose-winner]")).toBeVisible();
  await expect(notice).toHaveText(text);

  await inBar(page, "[data-role=choose-winner]").click();
  await expect(inBar(page, "[data-role=choose-question]")).toHaveText("Keep a of hero? Your agent deletes the other 1 variant.");
  await expect(notice).toHaveText(text);
  await inBar(page, "[data-role=choose-cancel]").click();
  await expect(notice).toHaveText(text);

  await inBar(page, "[data-role=choose-uncertain-dismiss]").click();
  await expect(inBar(page, "[data-role=choose-uncertain]")).toBeEmpty();
  await expect(inBar(page, "[data-role=choose-winner]")).toBeFocused();
  expect(fake.posts).toHaveLength(1);
});

test("the notice of a choice that may be stored stays when the page has no slot left to show", async ({ page, openFixture, fixtureServer }) => {
  const fake = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await mountHero(page, ["a", "b"]);
  await mountBar(page, { daemonUrl: fake.url, token: fake.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await openPanel(page, "variants");

  fake.dropFeedbackAnswer = true;
  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-send]").click();
  const notice = inBar(page, "[data-role=choose-uncertain-text]");
  await expect(notice).toHaveText(
    "Your choice of a for hero may already be stored: the daemon gave no clear answer. Check the inbox before choosing again.");

  // The slot goes (its Variants unmounts): the panel shows no slot, and the notice stays without a start button.
  await page.evaluate(() => (globalThis as unknown as { __heroDispose?: () => void }).__heroDispose?.());
  await expect(inBar(page, "[data-role=variants]")).toBeHidden();
  await expect(notice).toBeVisible();
  await expect(inBar(page, "[data-role=choose-winner]")).toBeHidden();
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeHidden();

  await inBar(page, "[data-role=choose-uncertain-dismiss]").click();
  await expect(inBar(page, "[data-role=choose]")).toBeHidden();
  expect(fake.posts).toHaveLength(1);
});

test("each choice that gets no clear answer keeps its own notice: dismissing one leaves the others, and a later sent choice keeps them", async ({ page, openFixture, fixtureServer }) => {
  const fake = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await registerSlots(page, [PRICING]);
  await mountHero(page, ["a", "b"]);
  await mountBar(page, { daemonUrl: fake.url, token: fake.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await openPanel(page, "variants");

  const items = inBar(page, "[data-role=choose-uncertain-item]");
  const heroNotice = inBar(page, "[data-role=choose-uncertain-item][data-slot=hero]");
  const pricingNotice = inBar(page, "[data-role=choose-uncertain-item][data-slot=pricing]");
  async function sendFor(slot: string): Promise<void> {
    await inBar(page, "[data-role=slot-select]").selectOption(slot);
    await inBar(page, "[data-role=choose-winner]").click();
    await inBar(page, "[data-role=choose-send]").click();
  }

  fake.dropFeedbackAnswer = true;
  await sendFor("hero");
  await sendFor("pricing");
  await expect(items).toHaveCount(2);
  await expect(heroNotice).toContainText("Your choice of a for hero may already be stored");
  await expect(pricingNotice).toContainText("Your choice of v1 for pricing may already be stored");

  // Dismissing hero's notice leaves pricing's, whose Dismiss takes the focus.
  await heroNotice.getByRole("button", { name: "Dismiss the notice about a for hero" }).click();
  await expect(items).toHaveCount(1);
  await expect(pricingNotice).toBeVisible();
  await expect(pricingNotice.locator("[data-role=choose-uncertain-dismiss]")).toBeFocused();

  // Another unclear send for hero, then a sent choice for pricing: both notices stay.
  await sendFor("hero");
  await expect(items).toHaveCount(2);
  fake.dropFeedbackAnswer = false;
  await sendFor("pricing");
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText(sent("pricing", "v1"));
  await expect(items).toHaveCount(2);
  await expect(heroNotice).toBeVisible();
  await expect(pricingNotice).toBeVisible();

  await heroNotice.locator("[data-role=choose-uncertain-dismiss]").click();
  await expect(items).toHaveCount(1);
  await pricingNotice.locator("[data-role=choose-uncertain-dismiss]").click();
  await expect(items).toHaveCount(0);
  await expect(inBar(page, "[data-role=choose-winner]")).toBeFocused();
  expect(fake.posts.map((post) => post.draft)).toEqual([["hero", "a"], ["pricing", "v1"], ["hero", "a"], ["pricing", "v1"]]
    .map(([slot, variant]) => expect.objectContaining({ kind: "choose_variant", choice: { slot, variant } })));
});

/** Registers `hero` with `variants`, as a mounted Variants component would, replacing any earlier registration this way. */
async function mountHero(page: Page, variants: readonly string[]): Promise<void> {
  await page.evaluate((next) => {
    const scope = globalThis as unknown as { __heroDispose?: () => void };
    const previous = scope.__heroDispose;
    // A hot update mounts the new definition, then unmounts the old one, so the slot takes the new variants.
    scope.__heroDispose = window.fixture.getVariantsRegistry().register({ slot: "hero", variants: [...next], defaultVariant: "a" });
    previous?.();
  }, variants);
}

test("a variant added to the slot while the confirmation is open withdraws it: the count it asked about no longer holds", async ({ page, openFixture, fixtureServer }) => {
  const fake = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await mountHero(page, ["a", "b"]);
  await mountBar(page, { daemonUrl: fake.url, token: fake.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await openPanel(page, "variants");

  await inBar(page, "[data-role=choose-winner]").click();
  await expect(inBar(page, "[data-role=choose-question]")).toHaveText("Keep a of hero? Your agent deletes the other 1 variant.");
  await inBar(page, "[data-role=choose-note]").fill("Keep the first");
  await mountHero(page, ["a", "b", "c"]);
  await expect(inBar(page, "[data-variant=c]")).toBeVisible();
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeHidden();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText("The page changed since you chose a for hero; nothing was sent. Choose again.");
  expect(fake.posts).toEqual([]);

  // A fresh confirmation counts the variants shown now.
  await inBar(page, "[data-role=choose-winner]").click();
  await expect(inBar(page, "[data-role=choose-question]")).toHaveText("Keep a of hero? Your agent deletes the other 2 variants.");
  await expect(inBar(page, "[data-role=choose-note]")).toHaveValue("");
});

test("a variant added during a send withdraws the confirmation once the refusal arrives, so nothing is retried against it", async ({ page, openFixture, fixtureServer }) => {
  const fake = await fakeDaemon(page, fixtureServer.origin);
  await openFixture();
  await mountHero(page, ["a", "b"]);
  await mountBar(page, { daemonUrl: fake.url, token: fake.token });
  await expect(inBar(page, "[data-role=status]")).toHaveText("Connected");
  await openPanel(page, "variants");

  let release!: () => void;
  fake.holdFeedback = new Promise((resolve) => { release = resolve; });
  fake.failFeedback = 409;
  await inBar(page, "[data-role=choose-winner]").click();
  await inBar(page, "[data-role=choose-send]").click();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText("Sending…");
  await mountHero(page, ["a", "b", "c"]);
  await expect(inBar(page, "[data-variant=c]")).toBeVisible();
  // The send in progress keeps the confirmation until it settles.
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeVisible();
  release();
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText("Your choice of a for hero was not sent: The daemon refused it (409): The store is locked");
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeHidden();
  expect(fake.posts).toEqual([]);
  expect(fake.requests.filter((request) => request.method === "POST" && request.path === "/feedback")).toHaveLength(1);
});

/** The status of a stored choice: recorded, and applied only if no other choice waits for the slot. */
function sent(slot: string, variant: string): string {
  return `Sent: your choice of ${variant} for ${slot}. If another choice for ${slot} waits, your agent applies none `
    + "of them and asks you to archive every waiting one, then choose once more.";
}
