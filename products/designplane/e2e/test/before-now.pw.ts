import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startDesignplaneDaemon } from "@designplane/cli/daemon";
import { expect, test } from "@playwright/test";
import { writingAgent } from "./support/agent.js";
import { copyExample, type ProjectCopy, type RunningServer } from "./support/project.js";

const FILE = "src/design/landing/block.frame.svelte";
const OLD = `<p style="margin: 0; height: 400px; background: rgb(0, 128, 0)">The old page</p>\n`;
const NEW = `<p style="margin: 0; height: 400px; background: rgb(200, 0, 0)">The new page</p>\n`;
const AGENT = "writing-agent";

let project: ProjectCopy;
let server: RunningServer;
/** Lets the agent write. */
let write: () => void;
let daemon: Awaited<ReturnType<typeof startDesignplaneDaemon>> | undefined;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  project = await copyExample("svelte", []);
  await writeFile(join(project.root, FILE), OLD);
  // An undo needs the project's own Git history.
  for (const command of [["init", "-q"], ["add", "src"], ["commit", "-qm", "The page as it was"]]) {
    const git = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.test", ...command], { cwd: project.root, encoding: "utf8" });
    expect(git.status, git.stderr).toBe(0);
  }
  const own = join(project.root, ".designplane");
  const ready = new Promise<void>((resolve) => {
    write = resolve;
  });
  const options = {
    projectRoot: project.root,
    adapters: { [AGENT]: writingAgent({ kind: AGENT, file: FILE, contents: NEW, ready }) },
    projectsFile: join(own, "projects-test.json"),
    // Not in the public types: without it the daemon would use the list of agent homes of whoever runs the test.
    iteration: { homesFile: join(own, "homes-test.json") },
  };
  daemon = await startDesignplaneDaemon(options);
  server = await project.start();
});

test.afterAll(async () => {
  await project?.remove();
  await daemon?.close();
});

test("after an agent's change the canvas offers Before and Now, and Before shows the old page", async ({ page }) => {
  // The library that draws the picture made a helper frame and wrote to it while its document was being replaced. That
  // takes a moment of varying length; here it lasts, so a picture that depends on it fails every time.
  await page.addInitScript(() => {
    const srcdoc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "srcdoc")!;
    Object.defineProperty(HTMLIFrameElement.prototype, "srcdoc", {
      ...srcdoc,
      set(this: HTMLIFrameElement, markup: string) {
        srcdoc.set!.call(this, markup);
        if (this.contentDocument) Object.defineProperty(this.contentDocument, "body", { configurable: true, get: () => null });
      },
    });
  });
  // The pictures the tiles answer the canvas with (`null` for one that failed).
  await page.addInitScript(() => {
    const pictures: (string | null)[] = ((window as unknown as Record<string, unknown>).pictures = []);
    window.addEventListener("message", ({ data }) => {
      if (data?.type === "captured") pictures.push(data.pngBase64);
    });
  });
  const pictures = () => page.evaluate(() => (window as unknown as { pictures: (string | null)[] }).pictures);
  const tile = page.locator('article.tile:has([data-tile="landing/block@1440"])');
  const shown = tile.frameLocator("iframe").locator("p");
  const open = async () => {
    await page.goto(server.openUrl);
    await page.getByRole("navigation", { name: "Pages and frames" }).getByRole("group", { name: "block", exact: true }).locator("button.outline-frame").click();
    await expect(shown).toHaveText("The old page", { timeout: 10_000 });
  };
  // The first pages make a new dev server build its dependencies, which reloads them; the second time it has them.
  await expect(open).toPass({ timeout: 60_000 });
  await open();

  await page.evaluate(async (agent) => {
    const response = await fetch("/iteration/defaults", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${sessionStorage.getItem("devroll:page-key")}` },
      body: JSON.stringify({ agent: { agent, homeId: null, model: null, permission: "edit" }, recipient: "built-in" }),
    });
    if (!response.ok) throw new Error(`The agent could not be chosen (${response.status}): ${await response.text()}`);
  }, AGENT);

  await page.getByRole("toolbar", { name: "Canvas tools" }).getByRole("button", { name: "Comment", exact: true }).click();
  await expect(tile.frameLocator("iframe").locator("html")).toHaveCSS("cursor", "crosshair");
  const body = tile.frameLocator("iframe").locator("body");
  await body.evaluate((element) => {
    const added: string[] = ((window as unknown as Record<string, unknown>).added = []);
    new MutationObserver((records) => {
      for (const { addedNodes } of records) for (const node of addedNodes) added.push(node.nodeName);
    }).observe(element, { childList: true });
  });
  await shown.click();
  // The one the comment carries.
  await expect.poll(async () => (await pictures()).length).toBe(1);
  const comment = page.getByRole("region", { name: "Comment on this element" });
  await comment.getByRole("textbox", { name: "Comment" }).fill("Make it red");
  await comment.getByRole("button", { name: "Send", exact: true }).click();

  // The one from before the turn's change.
  await expect.poll(async () => (await pictures()).length).toBe(2);
  expect((await pictures()).every((png) => png !== null), "both pictures were made").toBe(true);
  expect(await body.evaluate(() => (window as unknown as { added: string[] }).added), "added to the page's body").toEqual([]);
  // The daemon tells of a tool once it has looked at the file as it was. Only then may the agent write: undo asks about
  // a file that no tool explains.
  await expect.poll(() => page.evaluate(async () => {
    const response = await fetch("/iteration/turns", { headers: { authorization: `Bearer ${sessionStorage.getItem("devroll:page-key")}` } });
    const { turns } = await response.json() as { turns: { tools: { summary: string }[] }[] };
    return turns.flatMap(({ tools }) => tools.map(({ summary }) => summary));
  })).toEqual([FILE]);
  write();

  const result = page.getByRole("region", { name: "Review the change to block" });
  await expect(result).toBeVisible();
  await expect(shown).toHaveText("The new page");
  await expect(result.getByRole("button", { name: "Now", exact: true })).toHaveAttribute("aria-pressed", "true");
  await result.getByRole("button", { name: "Before", exact: true }).click();

  const before = page.getByRole("img", { name: "block before the change" });
  await expect(before).toBeVisible();
  const colour = await before.evaluate(async (element) => {
    const image = element as HTMLImageElement;
    await image.decode();
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [image.naturalWidth, image.naturalHeight];
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return [...context.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data];
  });
  expect(colour, "the middle of the old page").toEqual([0, 128, 0, 255]);

  await result.getByRole("button", { name: "Now", exact: true }).click();
  await expect(before).toHaveCount(0);
  await result.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(result).toHaveCount(0);
  expect(await readFile(join(project.root, FILE), "utf8")).toBe(OLD);
});
