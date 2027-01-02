// Numbers that change while someone looks at them: their digits are equally wide, and what stands beside them keeps its place.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startDesignplaneDaemon } from "@designplane/cli/daemon";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { writingAgent } from "./support/agent.js";
import { copyExample, type ProjectCopy, type RunningServer } from "./support/project.js";

const FILE = "src/design/landing/block.frame.svelte";
const PAGE = `<p style="margin: 0; height: 400px">A page</p>\n`;
const AGENT = "writing-agent";
const TOP_BAR_AGENT = "top-bar-agent";
const LONG_NAME_AGENT = "long-name-agent";
const LONG_NAME = "pebble-shelf-with-a-name-that-goes-on-for-about-sixty-letters";

let project: ProjectCopy;
let server: RunningServer;
let daemon: Awaited<ReturnType<typeof startDesignplaneDaemon>> | undefined;
/** Starts the agent's tenth tool. */
let tenth: () => void;
/** Ends the agent's turn. */
let finish: () => void;
let finishTopBarTurn: () => void;
let finishLongNameTurn: () => void;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  project = await copyExample("svelte", []);
  const manifest = join(project.root, "package.json");
  await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest, "utf8")) as object, name: "pebble-shelf" }));
  await writeFile(join(project.root, FILE), PAGE);
  const own = join(project.root, ".designplane");
  const ready = new Promise<void>((resolve) => { finish = resolve; });
  const topBarReady = new Promise<void>((resolve) => { finishTopBarTurn = resolve; });
  const longNameReady = new Promise<void>((resolve) => { finishLongNameTurn = resolve; });
  const last = new Promise<void>((resolve) => { tenth = resolve; });
  const more = [...Array.from({ length: 8 }, () => Promise.resolve()), last];
  const options = {
    projectRoot: project.root,
    adapters: {
      [AGENT]: writingAgent({ kind: AGENT, file: FILE, contents: PAGE, ready, more }),
      [TOP_BAR_AGENT]: writingAgent({ kind: TOP_BAR_AGENT, file: FILE, contents: PAGE, ready: topBarReady }),
      [LONG_NAME_AGENT]: writingAgent({ kind: LONG_NAME_AGENT, file: FILE, contents: PAGE, ready: longNameReady }),
    },
    projectsFile: join(own, "projects-test.json"),
    // Not in the public types: without it the daemon would use the list of agent homes of whoever runs the test.
    iteration: { homesFile: join(own, "homes-test.json") },
  };
  daemon = await startDesignplaneDaemon(options);
  server = await project.start();
});

test.afterAll(async () => {
  tenth?.();
  finish?.();
  finishTopBarTurn?.();
  finishLongNameTurn?.();
  await daemon?.close();
  await project?.remove();
});

/** The left edge of each element. */
const places = (elements: readonly Locator[]) => Promise.all(elements.map((each) => each.evaluate((element) =>
  Math.round(element.getBoundingClientRect().left * 100) / 100,
)));

/** A digit beside the % sign may sit a third of a pixel closer; nobody sees less than half a pixel. */
function expectStill(now: Awaited<ReturnType<typeof places>>, before: typeof now, when = "") {
  for (const [index, left] of now.entries()) expect(Math.abs(left - (before[index] ?? NaN)), `${when} element ${index}`).toBeLessThan(0.5);
}

/** The width of the text in an element, without the room around it. */
const textWidth = (element: Locator) => element.evaluate((node) => {
  const range = document.createRange();
  range.selectNodeContents(node);
  return Math.round(range.getBoundingClientRect().width * 100) / 100;
});

test("the tools at the bottom stand still while the zoom goes from 10% to 200%", async ({ page }) => {
  await page.goto(server.openUrl);
  const bar = page.getByRole("toolbar", { name: "Canvas tools" });
  const zoom = bar.getByRole("button", { name: "Zoom", exact: true });
  const number = zoom.locator('[data-uifn-part="label"]');
  const buttons = ["Comment", "Zoom out", "Zoom in", "Fit", "Full view"].map((name) => bar.getByRole("button", { name, exact: true }));
  // The check has run: its words do not change any more.
  await expect(bar.getByRole("button", { name: /fix$/ })).toBeVisible();

  for (let step = 0; step < 20 && await number.innerText() !== "10%"; step += 1) await bar.getByRole("button", { name: "Zoom out" }).click();
  await expect(number).toHaveText("10%");
  const before = await places(buttons);
  const widths = new Map<number, Set<number>>();
  for (let step = 0; step < 20; step += 1) {
    const text = await number.innerText();
    widths.set(text.length, (widths.get(text.length) ?? new Set()).add(await textWidth(number)));
    expectStill(await places(buttons), before, `at ${text}`);
    if (text === "200%") break;
    await bar.getByRole("button", { name: "Zoom in" }).click();
    await expect(number).not.toHaveText(text);
  }
  await expect(number).toHaveText("200%");
  for (const each of widths.values()) expect(Math.max(...each) - Math.min(...each)).toBeLessThan(0.5);
});

async function startWorkingChat(page: Page, agent: string) {
  await page.goto(server.openUrl);
  const newChat = page.getByRole("button", { name: "New chat" }).first();
  await expect(newChat).toBeVisible();
  await page.evaluate(async (agent) => {
    const answer = await fetch("/iteration/defaults", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${sessionStorage.getItem("devroll:page-key")}` },
      body: JSON.stringify({ agent: { agent, homeId: null, model: null, permission: "edit" }, recipient: "built-in" }),
    });
    if (!answer.ok) throw new Error(`${answer.status} ${await answer.text()}`);
  }, agent);
  // Read the saved defaults with a fresh client before starting the chat.
  await page.reload();
  await newChat.click();
  const chat = page.locator("devroll-chat");
  await chat.getByRole("textbox").fill("Change the page");
  await chat.getByRole("textbox").press("Enter");
  return chat;
}

test("one working agent leaves room for the panel button on narrow windows", async ({ page }) => {
  try {
    await startWorkingChat(page, TOP_BAR_AGENT);
    const header = page.getByRole("banner");
    const chip = header.getByRole("button", { name: "Threads an agent is working on" });
    await expect(chip.locator(".tabular-nums")).toHaveText("1");
    await header.getByRole("button", { name: "Hide the panel" }).click();
    const panel = header.getByRole("button", { name: "Show the panel" });

    for (const width of [380, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(header.getByRole("group", { name: "Widths on the canvas" })).toBeInViewport();
      await expect(panel, `at ${width}px`).toBeInViewport({ ratio: 1 });
    }
  } finally {
    finishTopBarTurn();
    await expect(page.getByRole("button", { name: "Threads an agent is working on" })).toHaveCount(0);
  }
});

test("a long project name shortens and leaves the controls beside it their room", async ({ page }) => {
  await page.route(/\/info(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const { project } = await response.json() as { project: object };
    await route.fulfill({ response, json: { project: { ...project, name: LONG_NAME } } });
  });
  try {
    await startWorkingChat(page, LONG_NAME_AGENT);
    const header = page.getByRole("banner");
    await expect(header.getByRole("button", { name: "Threads an agent is working on" }).locator(".tabular-nums")).toHaveText("1");
    await header.getByRole("button", { name: "Hide the panel" }).click();
    const panel = header.getByRole("button", { name: "Show the panel" });
    const name = header.getByText(LONG_NAME, { exact: true });
    // The project's button and every control after it, in order; the widths count as one, because they scroll in their own box.
    const controls = header.locator('h1 button, [role="group"], button:not([role="group"] *, h1 *)');

    for (const width of [480, 560, 700, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      await expect.soft(panel, `at ${width}px`).toBeInViewport({ ratio: 1 });
      const overlaps = await controls.evaluateAll((all) => all.map((each) => each.getBoundingClientRect())
        .flatMap((box, index, boxes) => index > 0 && box.left < boxes[index - 1]!.right - 0.5 ? [`${index}: ${(boxes[index - 1]!.right - box.left).toFixed(1)}px`] : []));
      expect.soft(overlaps, `overlaps at ${width}px`).toEqual([]);
      expect.soft(await name.evaluate((element) => element.scrollWidth - element.clientWidth), `the name at ${width}px`).toBeGreaterThan(0);
    }
  } finally {
    finishLongNameTurn();
    await expect(page.getByRole("button", { name: "Threads an agent is working on" })).toHaveCount(0);
  }
});

test("the full project name fits in the top bar in full width at 390 px", async ({ page }) => {
  await page.goto(server.openUrl);
  await page.getByRole("button", { name: "Full width · /", exact: true }).click();
  await expect(page.getByRole("group", { name: "Full width", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 800 });
  const name = page.getByRole("banner").getByText("pebble-shelf", { exact: true });
  await expect(name).toBeVisible();
  await expect.poll(() => name.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
});

test("the arrow beside the number of tools stands still from 9 to 10", async ({ page }) => {
  const chat = await startWorkingChat(page, AGENT);
  const line = chat.locator('[data-role="tools-used"] > summary');
  const number = line.locator(".count");
  // The pill grows by its digit; where it starts and the arrow after it do not move.
  const besides = [number, line.locator(".icon").last()];
  await expect(number).toHaveText("9");
  const before = await places(besides);
  tenth();
  await expect(number).toHaveText("10");
  expectStill(await places(besides), before);
});

test("the tools beside the number of things to fix stand still from 9 to 10", async ({ page }) => {
  let found = 9;
  await page.route(/\/check(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, result: { ...body.result, problems: Array.from({ length: found }, (_, index) => ({ code: "open_variants", message: `Problem ${index + 1}`, filePath: null })) } } });
  });
  await page.goto(server.openUrl);
  const bar = page.getByRole("toolbar", { name: "Canvas tools" });
  const number = bar.getByRole("button", { name: /to fix$/ });
  await expect(number).toHaveText("9 to fix");
  const buttons = ["Comment", "Fit", "Full view"].map((name) => bar.getByRole("button", { name, exact: true }));
  await number.click();
  const before = await places(buttons);
  found = 10;
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(number).toHaveText("10 to fix");
  expectStill(await places(buttons), before);
});
