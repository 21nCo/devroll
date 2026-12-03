import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { feedbackSchema } from "@iterbar/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium, expect } from "@playwright/test";
import { recordWithOwnedProcesses, untilAborted } from "./processes.mjs";
import { mediaNames } from "./runner.mjs";

const workspaceRequire = createRequire(import.meta.url);
const cli = join(dirname(workspaceRequire.resolve("@iterbar/cli/package.json")), "dist", "cli.js");
const comment = "Could we make this heading friendlier?";
const reply = "This scripted reply marks the example feedback as done.";

async function record(origin, root, stage, signal) {
  signal.throwIfAborted();
  const browser = await chromium.launch({
    timeout: 20_000,
    handleSIGHUP: false,
    handleSIGINT: false,
    handleSIGTERM: false,
  });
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
      try {
        await untilAborted(() => context.close(), AbortSignal.timeout(10_000));
      } catch (error) {
        interrupted.abort(error);
        throw error;
      }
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

const [origin, root, stage] = process.argv.slice(2);
const interrupted = new AbortController();
const stop = () => interrupted.abort(new Error("Media recorder interrupted"));
process.once("message", stop);
process.once("disconnect", stop);
if (!process.connected) stop();
const signal = AbortSignal.any([interrupted.signal, AbortSignal.timeout(60_000)]);
try {
  await recordWithOwnedProcesses(() => record(origin, root, stage, signal), signal);
} catch (error) {
    // The recorder has reaped its children. Leave any pending Playwright
    // operation behind in this process before the parent removes the app.
    writeSync(2, `${error.message}\n`);
    process.exit(1);
} finally {
  if (process.connected) process.disconnect();
}
