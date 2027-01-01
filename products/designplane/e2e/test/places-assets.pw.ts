// Versions of an asset, the winner, and an asset the brand lacks, with a stand-in agent that edits assets.json.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { writingAgent } from "./support/agent.js";
import { startPlaces, type PlacesServer } from "./support/places.js";

const FILE = "src/design/assets.json";
const AGENT = "writing-agent";
interface Assets { brands: { assets: Record<string, unknown> }[] }
const source = await readFile(join(dirname(fileURLToPath(import.meta.url)), "support/pebble-project/assets.json"), "utf8");
const changed = (edit: (assets: Assets) => void): string => {
  const assets = JSON.parse(source) as Assets;
  edit(assets);
  return JSON.stringify(assets);
};
const VERSIONS = changed(({ brands }) => { brands[0]!.assets["card"] = { versions: { First: "brand/card-light.svg", Second: "brand/code-card.svg" } }; });

let places: PlacesServer;
const requests: string[] = [];
test.beforeEach(({ page }) => {
  requests.length = 0;
  page.on("request", (request) => { if (/^(?:https?|wss?):/.test(request.url())) requests.push(request.url()); });
});
// Also with the menus open and while an agent is asked, only the project's dev server and the local daemon are asked.
test.afterEach(async () => {
  await places?.close();
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter((url) => !/^(?:http|ws):\/\/127\.0\.0\.1:/.test(url))).toEqual([]);
});

async function open(page: Page, before: string, after: string): Promise<void> {
  places = await startPlaces(null, "/", { [AGENT]: writingAgent({ kind: AGENT, file: FILE, contents: after, ready: Promise.resolve() }) });
  await writeFile(join(places.root, FILE), before);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(await places.openUrl());
  await expect(page.getByRole("button", { name: "Open viewer" })).toHaveCount(2);
  await page.evaluate(async (agent) => {
    const answer = await fetch("/iteration/defaults", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${sessionStorage.getItem("devroll:page-key")}` },
      body: JSON.stringify({ agent: { agent, homeId: null, model: null, permission: "edit" }, recipient: "built-in" }),
    });
    if (!answer.ok) throw new Error(`${answer.status} ${await answer.text()}`);
  }, AGENT);
}
const picture = async (path: string) => (await readFile(join(places.root, path))).toString("base64");
const messages = (page: Page) => page.locator("devroll-chat article.message:not(.draft)");

test("a version is shown in every place, and the winner is kept by the agent", async ({ page }) => {
  await open(page, VERSIONS, changed(({ brands }) => { brands[0]!.assets["card"] = "brand/code-card.svg"; }));
  await page.getByRole("button", { name: "Open viewer" }).first().click();
  const shown = page.getByRole("main", { name: "Viewer" }).locator("article").first().frameLocator("iframe").frameLocator("iframe").locator('img[data-asset="card"]').first();
  await expect(shown).toHaveAttribute("src", new RegExp((await picture("brand/card-light.svg")).slice(0, 400).replace(/[+/]/g, "\\$&")));

  await page.getByRole("button", { name: "Version of the Card: First" }).click();
  await page.getByRole("menuitem", { name: "Second", exact: true }).click();
  await expect.poll(() => shown.getAttribute("src")).toContain(await picture("brand/code-card.svg"));
  await page.getByRole("button", { name: "The next place (→)" }).click();
  await expect.poll(() => shown.getAttribute("src")).toContain(await picture("brand/code-card.svg"));

  await page.getByRole("button", { name: "Version of the Card: Second" }).click();
  await page.getByRole("menuitem", { name: "Pick Second as the winner" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Start the thread" }).click();
  await expect(messages(page).filter({ hasText: 'Keep the version "Second" of the Card of Tern, exactly 1200 × 630' })).toHaveCount(1);
  await expect(page.getByRole("button", { name: /^Version of the Card/ })).toHaveCount(0);
  await expect.poll(() => shown.getAttribute("src")).toContain(await picture("brand/code-card.svg"));
});

test("versions can be viewed with agent chat off", async ({ page }) => {
  places = await startPlaces(null);
  await writeFile(join(places.root, FILE), VERSIONS);
  await page.goto(await places.openUrl());
  await page.getByRole("button", { name: "Open viewer" }).first().click();
  await page.getByRole("button", { name: "Version of the Card: First" }).click();
  await expect(page.getByRole("menuitem", { name: /as the winner/ })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Second", exact: true }).click();
  const shown = page.getByRole("main", { name: "Viewer" }).locator("article").first().frameLocator("iframe").frameLocator("iframe").locator('img[data-asset="card"]').first();
  await expect.poll(() => shown.getAttribute("src")).toContain(await picture("brand/code-card.svg"));
});

test("a missing asset is asked for once, and stands on the board when the agent has made it", async ({ page }) => {
  await open(page, source, changed(({ brands }) => { brands[1]!.assets["badge"] = "brand/badge-light.svg"; }));
  const missing = page.getByRole("button", { name: "Assets that are not made yet" });
  await expect(missing).toHaveCount(1);
  await expect(missing).toHaveText("1 not made yet");
  await missing.press("Enter");
  await page.getByRole("menuitem", { name: "Ask for the Badge" }).click();
  await expect(messages(page).filter({ hasText: "Make the Badge of Wren, exactly" })).toHaveCount(1);
  await expect(missing).toHaveCount(0);
  await expect(page.locator("article.tile", { hasText: "Badge" })).toHaveCount(2);
});

test("the first messages of an asset only fill the field", async ({ page }) => {
  await open(page, source, source);
  await page.getByRole("button", { name: "Open viewer" }).first().click();
  const starters = page.locator('devroll-chat [data-role="starter"]');
  await expect(starters).toHaveText(["Make the text larger", "Two more versions", "Fit every crop", "Check it on dark"]);
  await starters.nth(1).click();
  await expect(page.locator("devroll-chat textarea")).toHaveValue("Make two more versions of this, each with a different idea.");
  await expect(messages(page)).toHaveCount(0);
});
