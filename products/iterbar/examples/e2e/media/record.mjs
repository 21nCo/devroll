/* global CSS, document */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { bearerAuthorization, feedbackListResponseSchema, feedbackSchema, SCHEMA_VERSION } from "@iterbar/core";
import { chromium, expect } from "@playwright/test";
import { checkEncoder, encodeVideo, videoFps } from "./encode.mjs";
import { mediaNames } from "./runner.mjs";

const viewport = { width: 1200, height: 750 };
const comment = "Could we make this heading friendlier?";
const reply = "This scripted reply marks the example feedback as done.";

async function checkedFetch(url, signal, options) {
  const response = await fetch(url, { ...options, signal, redirect: "error" });
  if (!response.ok) throw new Error(`${new URL(url).pathname} returned HTTP ${response.status}`);
  return response.json();
}

async function connect(preview, signal) {
  const { daemonUrl, token } = await checkedFetch(new URL("/__iterbar/config", preview), signal);
  const daemon = new URL(daemonUrl);
  if (daemon.protocol !== "http:" || daemon.hostname !== "127.0.0.1" || !daemon.port || typeof token !== "string") {
    throw new Error("The preview must serve an Iterbar daemon on 127.0.0.1");
  }
  const headers = { authorization: bearerAuthorization(token), "content-type": "application/json" };
  const list = await checkedFetch(new URL("/feedback", daemon), signal, { headers });
  if (feedbackListResponseSchema.parse(list).items.length > 0) {
    throw new Error("Start the example with a fresh Iterbar store before capturing");
  }
  return {
    daemon,
    send: (path, payload) => checkedFetch(new URL(path, daemon), signal, {
      method: "POST",
      headers,
      body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...payload }),
    }),
  };
}

async function waitForFrame(ready, signal, message) {
  try {
    await wait(5_000, undefined, { signal: AbortSignal.any([signal, ready]) });
  } catch (error) {
    signal.throwIfAborted();
    if (!ready.aborted) throw error;
  }
  if (!ready.aborted) throw new Error(message);
}

async function capturePage(page, preview, stage, signal) {
  const { daemon, send } = await connect(preview, signal);
  const frames = [];
  const shot = (name) => page.screenshot({ path: join(stage, name), quality: 92, animations: "disabled", caret: "hide" });
  const bar = page.locator("iterbar-bar");
  const loaded = await page.goto(preview.href, { waitUntil: "domcontentloaded" });
  if (!loaded?.ok() || page.url() !== preview.href) throw new Error("Could not open the React example at the preview URL");
  const commentButton = bar.locator("[data-role=comment]");
  const logo = bar.locator("[data-role=logo]");
  await expect(logo).toBeVisible();
  if (!await commentButton.isVisible()) await logo.click();
  await expect(bar.locator("[data-role=status]")).toHaveText("Connected");
  await page.addStyleTag({ content: 'body { font-family: "Iterbar Twenty One Native", sans-serif; }' });
  await page.evaluate(() => Promise.all([400, 700].map((weight) => document.fonts.load(`${weight} 16px "Iterbar Twenty One Native"`))));
  let frameReady = new AbortController();
  let frameAfter = 0;
  await page.screencast.start({
    size: viewport,
    fps: videoFps,
    onFrame: ({ data, timestamp }) => {
      frames.push({ data, timestamp });
      if (timestamp >= frameAfter) frameReady.abort();
    },
  });
  await waitForFrame(frameReady.signal, signal, "Chromium did not start delivering screencast frames");
  await wait(600, undefined, { signal });

  await commentButton.click();
  await page.locator("#hero").click();
  await bar.locator("[data-role=composer-evidence]").uncheck();
  await bar.locator("[data-role=composer-text]").fill(comment);
  await shot(mediaNames[0]);
  await wait(900, undefined, { signal });
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url() === new URL("/feedback", daemon).href && response.request().method() === "POST"),
    bar.locator("[data-role=composer-send]").click(),
  ]);
  if (!response.ok()) throw new Error(`Posting feedback failed with HTTP ${response.status()}`);
  const created = feedbackSchema.parse(await response.json());
  if (created.kind !== "comment" || created.text !== comment || !created.target?.sourceLocation) {
    throw new Error("Expected the posted comment to include the React example's source location");
  }

  const inbox = bar.locator("[data-role=inbox-toggle]");
  if (await inbox.getAttribute("aria-expanded") !== "true") await inbox.click();
  const selector = await page.evaluate((id) => CSS.escape(id), created.id);
  const thread = bar.locator(`[data-feedback-id="${selector}"]`);
  await thread.locator("summary").click();
  const badge = thread.locator(".badge");
  await expect(badge).toHaveText("Open");
  await wait(500, undefined, { signal });
  const path = `/feedback/${encodeURIComponent(created.id)}`;
  await send(`${path}/status`, { status: "working" });
  await expect(badge).toHaveText("In progress");
  await wait(500, undefined, { signal });
  await send(`${path}/replies`, { author: { kind: "agent", name: "Iterbar media script" }, text: reply });
  await send(`${path}/status`, { status: "done" });
  await expect(badge).toHaveText("Done");
  const message = thread.locator(".reply-text");
  await expect(message).toHaveText(reply);
  await expect(message).toBeVisible();
  frameReady = new AbortController();
  frameAfter = Date.now();
  // A static document may not emit another frame until Chrome repaints.
  await page.addStyleTag({ content: "html { background-color: rgb(254 254 254); }" });
  await waitForFrame(frameReady.signal, signal, "Screencast did not deliver a frame of the Done state");
  await shot(mediaNames[1]);
  await wait(900, undefined, { signal });
  await page.screencast.stop();
  return frames;
}

export async function record(preview, stage, signal) {
  signal.throwIfAborted();
  await checkEncoder(signal);
  const browser = await chromium.launch({
    timeout: 15_000,
    handleSIGHUP: false,
    handleSIGINT: false,
    handleSIGTERM: false,
  });
  let closing;
  const close = () => closing ??= browser.close();
  const onAbort = () => { void close().catch(() => {}); };
  signal.addEventListener("abort", onAbort, { once: true });
  let frames;
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({
      viewport, deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce",
      locale: "en-US", timezoneId: "UTC",
    });
    context.setDefaultTimeout(10_000);
    const page = await context.newPage();
    frames = await capturePage(page, preview, stage, signal);
  } finally {
    signal.removeEventListener("abort", onAbort);
    await close();
  }
  // Keep the last frame in each output tick so closely spaced frames do not
  // extend the video. Timestamp gaps still preserve pauses on a static page.
  const sampled = new Map();
  const start = frames[0].timestamp;
  for (const { data, timestamp } of frames) {
    sampled.set(Math.max(0, Math.round((timestamp - start) * videoFps / 1_000)), data);
  }
  const sequence = [...sampled.entries()].sort(([left], [right]) => left - right);
  const directory = join(stage, "frames");
  await mkdir(directory);
  const manifest = [];
  for (const [index, [tick, data]] of sequence.entries()) {
    signal.throwIfAborted();
    const name = `frame-${index}.jpg`;
    await writeFile(join(directory, name), data);
    const nextTick = sequence[index + 1]?.[0];
    const hold = nextTick === undefined ? 0.92 : (nextTick - tick) / videoFps;
    manifest.push({ name, hold });
  }
  await encodeVideo(directory, manifest, join(stage, mediaNames[2]), signal);
  await rm(directory, { recursive: true });
}
