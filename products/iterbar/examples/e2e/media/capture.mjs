import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, realpath, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { feedbackSchema } from "@iterbar/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium, expect } from "@playwright/test";
import { mediaNames, runCapture } from "./runner.mjs";

const example = await realpath(fileURLToPath(new URL("../../vite-react/", import.meta.url)));
const workspace = fileURLToPath(new URL("../../../../../", import.meta.url));
const serverFile = fileURLToPath(new URL("./vite-server.mjs", import.meta.url));
const workspaceRequire = createRequire(import.meta.url);
const cli = join(dirname(workspaceRequire.resolve("@iterbar/cli/package.json")), "dist", "cli.js");
const comment = "Could we make this heading friendlier?";
const reply = "This scripted reply marks the example feedback as done.";

async function withVite(root, signal, use) {
  const child = fork(serverFile, [root, example, workspace], { stdio: ["ignore", "inherit", "inherit", "ipc"], execArgv: [] });
  const finished = new Promise((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", resolve);
  });
  const readySignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const ready = new Promise((resolve, reject) => {
    child.once("message", ({ port }) => resolve(`http://127.0.0.1:${port}`));
    void finished.then(() => reject(new Error("Capture Vite server exited before it was ready")));
    readySignal.addEventListener("abort", () => reject(readySignal.reason), { once: true });
    if (readySignal.aborted) reject(readySignal.reason);
  });
  let exitCode;
  try {
    await use(await ready);
  } finally {
    if (child.connected) child.send("stop", () => {});
    exitCode = await finished;
  }
  if (exitCode !== 0) throw new Error(`Capture Vite server did not exit cleanly (${exitCode})`);
}

async function record(origin, root, stage, signal) {
  signal.throwIfAborted();
  const browser = await chromium.launch({ timeout: 20_000, handleSIGINT: false, handleSIGTERM: false });
  try {
    const viewport = { width: 1200, height: 750 };
    const context = await browser.newContext({ viewport, recordVideo: { dir: join(root, "video"), size: viewport } });
    let video;
    try {
      context.setDefaultTimeout(10_000);
      const page = await context.newPage();
      video = page.video();
      const bar = page.locator("iterbar-bar");
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      const commentButton = bar.locator("[data-role=comment]");
      await expect(bar.locator("[data-role=logo]")).toBeVisible();
      if (!await commentButton.isVisible()) await bar.locator("[data-role=logo]").click();
      await expect(bar.locator("[data-role=status]")).toHaveText("Connected", { timeout: 15_000 });

      signal.throwIfAborted();
      await commentButton.click();
      await page.locator("#hero").click();
      await bar.locator("[data-role=composer-text]").fill(comment);
      await page.screenshot({ path: join(stage, mediaNames[0]), type: "jpeg", quality: 92 });
      await delay(650, undefined, { signal });
      const [response] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url());
          return url.hostname === "127.0.0.1" && url.pathname === "/feedback" && response.request().method() === "POST";
        }),
        bar.locator("[data-role=composer-send]").click(),
      ]);
      if (!response.ok()) throw new Error(`Posting feedback failed with HTTP ${response.status()}`);
      const created = feedbackSchema.parse(await response.json());
      if (created.kind !== "comment" || created.text !== comment || !created.target?.sourceLocation) {
        throw new Error("Expected the posted comment to include the example's source location");
      }

      const inbox = bar.locator("[data-role=inbox-toggle]");
      if (await inbox.getAttribute("aria-expanded") !== "true") await inbox.click();
      const selector = await page.evaluate((id) => globalThis.CSS.escape(id), created.id);
      const thread = bar.locator(`[data-feedback-id="${selector}"]`);
      await thread.locator("summary").click();
      await expect(thread.locator(".badge")).toHaveText("Open");
      await answer(root, created.id, thread, signal);
      await page.screenshot({ path: join(stage, mediaNames[1]), type: "jpeg", quality: 92 });
      await delay(1000, undefined, { signal });
    } finally {
      await context.close();
    }
    signal.throwIfAborted();
    await video.saveAs(join(stage, mediaNames[2]));
  } finally {
    await browser.close();
  }
}

async function answer(root, feedbackId, thread, signal) {
  const client = new Client({ name: "Iterbar media script", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp", "--root", root] });
  const options = { timeout: 10_000, signal };
  async function call(name, args) {
    signal.throwIfAborted();
    const result = await client.callTool({ name, arguments: { feedbackId, ...args } }, undefined, options);
    if (result.isError) throw new Error(`MCP ${name} failed: ${JSON.stringify(result.content)}`);
  }
  try {
    await client.connect(transport, options);
    await call("set_status", { status: "working" });
    await expect(thread.locator(".badge")).toHaveText("In progress");
    await delay(500, undefined, { signal });
    await call("reply", { text: reply });
    await call("set_status", { status: "done" });
    await expect(thread.locator(".badge")).toHaveText("Done");
    const message = thread.locator(".reply-text");
    await expect(message).toHaveText(reply);
    await expect(message).toBeVisible();
  } finally {
    await client.close();
  }
}

try {
  const [outputDirectory, ...rest] = process.argv.slice(2);
  if (!outputDirectory || rest.length) throw new Error("Usage: node media/capture.mjs <new-output-directory>");
  const id = createHash("sha256").update(example).digest("hex").slice(0, 16);
  const appRoot = join(await realpath(tmpdir()), `iterbar-media-${id}`);
  await runCapture({
    appRoot,
    outputDirectory: resolve(outputDirectory),
    capture: async ({ appRoot, stage, signal }) => {
      for (const entry of ["package.json", "index.html", "src"]) {
        signal.throwIfAborted();
        await cp(join(example, entry), join(appRoot, entry), { recursive: true });
      }
      await symlink(join(example, "node_modules"), join(appRoot, "node_modules"), "dir");
      signal.throwIfAborted();
      // Playwright allocates its profile and artifacts before Chromium starts.
      // Keep them in the owned app even if the launch itself fails.
      const previousTmpdir = process.env.TMPDIR;
      process.env.TMPDIR = appRoot;
      try {
        await withVite(appRoot, signal, (origin) => record(origin, appRoot, stage, signal));
      } finally {
        if (previousTmpdir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTmpdir;
      }
    },
  });
  console.log(`Wrote ${mediaNames.join(", ")} to ${resolve(outputDirectory)}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = error.signal === "SIGINT" ? 130 : error.signal === "SIGTERM" ? 143 : 1;
}
