import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type RunningDaemon } from "@iterbar/cli/daemon";
import { bearerAuthorization, SCHEMA_VERSION, type Feedback } from "@iterbar/core";
import { feedbackRecordPath } from "@iterbar/core/node";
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
  await expect(inBar(page, "[data-role=choose-status]")).toHaveText("Sent: your agent keeps v3 of pricing.");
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
  await expect(inBar(page, "[data-role=choose-status]")).toContainText("The choice was not sent: Choosing a winner needs the Iterbar daemon");
  await expect(inBar(page, "[data-role=choose-confirm]")).toBeVisible();
});
