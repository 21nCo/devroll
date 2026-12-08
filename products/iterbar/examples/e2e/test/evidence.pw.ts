import { execFile } from "node:child_process";
import { access, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test, type Page } from "@playwright/test";
import {
  bearerAuthorization,
  daemonInfoSchema,
  feedbackListResponseSchema,
  parseMessage,
  type DaemonInfo,
  type Feedback,
} from "@iterbar/core";
import { iterbarPaths } from "@iterbar/core/node";
import { validateEvidenceEvent } from "catchfn";
import { APPS, projectRoot, startVite, type ExampleApp, type ViteProcess } from "./support/apps.js";

// Once opted in, the bar in each app's vite dev attaches console, error, network and WebSocket evidence of the 30 s before
// and 5 s after a comment is sent (Send, or Send all for drafts) to the item the real daemon stores, in catchfn's evidence
// event v1 format, with Authorization and Cookie values redacted and no bodies; console arguments and error messages,
// names, values and scripts masked whole, keeping only numeric locations; a draft whose evidence the user removed is
// stored without it.

/** What every value a page writes into a console or error event becomes in the attachment. */
const MASKED = "[Masked]";

/** Credentials the page sends with a failed request, built here so no literal looks like a real one. */
const CREDENTIALS = { authorization: ["Bearer", "example-evidence-token"].join(" "), cookie: ["session", "example-evidence-cookie"].join("=") };

/** Requests the page makes that this test answers itself: `/__evidence/<name>` fails with a 500. */
const FAILING_PATH = "/__evidence/";
/** The body of every failed response, which no attachment may hold. */
const RESPONSE_BODY = "example-evidence-response-body";
/** A WebSocket the page opens that this test answers itself: it echoes what it is sent. */
const SOCKET_PATH = "/__evidence-socket";

interface EvidenceFile {
  schemaVersion: number;
  window: { start: number; end: number };
  omittedEvents: number;
  events: Record<string, unknown>[];
}

const bar = (page: Page, selector: string) => page.locator("iterbar-bar").locator(selector);

/** Records one page event: a failed request to `/__evidence/<name>`, finished before this returns. */
async function mark(page: Page, name: string): Promise<void> {
  await page.evaluate((url) => fetch(url).then(() => undefined), `${FAILING_PATH}${name}`);
}

/** The names of the `/__evidence/<name>` requests `file` holds, oldest first. */
const marks = (file: EvidenceFile): string[] => file.events.flatMap((event) => {
  const url = event.kind === "network" ? String(event.url) : "";
  return url.includes(FAILING_PATH) ? [url.slice(url.indexOf(FAILING_PATH) + FAILING_PATH.length)] : [];
});

async function daemonInfo(projectDirectory: string): Promise<DaemonInfo> {
  const text = await readFile(iterbarPaths(projectDirectory).daemonFile, "utf8");
  return parseMessage(daemonInfoSchema, JSON.parse(text), "daemon info");
}

async function daemonFetch(info: DaemonInfo, path: string, method = "GET"): Promise<Response> {
  return fetch(`http://${info.host}:${info.port}${path}`, { method, headers: { authorization: bearerAuthorization(info.token) } });
}

/** The stored item whose text is `text`, once the daemon has it. */
async function storedItem(info: DaemonInfo, text: string): Promise<Feedback> {
  let found: Feedback | undefined;
  await expect.poll(async () => {
    const response = await daemonFetch(info, "/feedback");
    const { items } = parseMessage(feedbackListResponseSchema, await response.json(), "feedback list");
    found = items.find((item) => item.text === text);
    return found !== undefined;
  }, { timeout: 30_000 }).toBe(true);
  return found!;
}

async function evidenceOf(info: DaemonInfo, item: Feedback): Promise<{ file: EvidenceFile; text: string }> {
  expect(item.evidence).not.toBeNull();
  const response = await daemonFetch(info, `/feedback/${item.id}/attachments/${item.evidence!.attachment.id}`);
  expect(response.status).toBe(200);
  const text = await response.text();
  return { file: JSON.parse(text) as EvidenceFile, text };
}

/** Picks `selector` in comment mode and types `text` into the composer. */
async function pickAndWrite(page: Page, selector: string, text: string): Promise<void> {
  const comment = bar(page, "[data-role=comment]");
  if (!(await comment.isVisible())) await bar(page, "[data-role=logo]").click();
  if ((await comment.getAttribute("aria-pressed")) !== "true") await comment.click();
  await page.locator(selector).click();
  await bar(page, "[data-role=composer-text]").fill(text);
}

const run = promisify(execFile);
const captureScript = fileURLToPath(new URL("../media/capture.mjs", import.meta.url));

/** Checks the three files a capture writes: two JPEGs and a WebM whose 50 fps frames are not all the same. */
async function expectMedia(output: string): Promise<void> {
  expect((await readdir(output)).sort()).toEqual(["comment-to-done.jpg", "comment-to-done.webm", "composer.jpg"]);
  for (const name of ["composer.jpg", "comment-to-done.jpg"]) {
    expect((await readFile(join(output, name))).subarray(0, 3).toString("hex")).toBe("ffd8ff");
  }
  expect((await readFile(join(output, "comment-to-done.webm"))).subarray(0, 4).toString("hex")).toBe("1a45dfa3");
  const { stdout } = await run("ffmpeg", [
    "-nostdin", "-v", "error", "-i", join(output, "comment-to-done.webm"), "-f", "framemd5", "-",
  ], { timeout: 15_000, killSignal: "SIGKILL" });
  expect(stdout).toMatch(/^#tb 0: 1\/50$/m);
  const frameHashes = stdout.split("\n").filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(",").at(-1)?.trim());
  expect(new Set(frameHashes).size).toBeGreaterThan(1);
}

/** Starts the app's daemon in its vite dev (the plugin starts it when a page first asks for its config) and reads its empty store. */
async function appFeedback(app: ExampleApp, dev: ViteProcess): Promise<{ info: DaemonInfo; list: () => Promise<Feedback[]> }> {
  const config = await fetch(`${dev.origin}/__iterbar/config`, { signal: AbortSignal.timeout(10_000) });
  expect(config.ok).toBe(true);
  await config.body?.cancel();
  const info = await daemonInfo(await projectRoot(app));
  expect(info.pid).toBe(dev.pid);
  const list = async () => {
    const response = await daemonFetch(info, "/feedback");
    return parseMessage(feedbackListResponseSchema, await response.json(), "feedback list").items;
  };
  expect(await list()).toEqual([]);
  return { info, list };
}

test("captures the composer, completed thread and video from a caller-started preview", async () => {
  test.setTimeout(220_000);
  const testInfo = test.info();
  const app = APPS.find(({ name }) => name === "vite-react")!;
  const parent = testInfo.outputDir;
  const output = testInfo.outputPath("media");
  await mkdir(parent, { recursive: true });
  const dev = await startVite(app, "dev");
  try {
    const { info, list } = await appFeedback(app, dev);
    try {
      await run(process.execPath, [captureScript, dev.origin, output], { timeout: 120_000 });
      expect(await readdir(parent)).toEqual(["media"]);
      await expectMedia(output);
      expect(await list()).toMatchObject([{ status: "done", replies: [{ author: { kind: "agent" } }] }]);
    } finally {
      const item = (await list()).find(({ text, pageUrl }) => text === "Could we make this heading friendlier?" && pageUrl === `${dev.origin}/`);
      if (item) await daemonFetch(info, `/feedback/${item.id}`, "DELETE");
    }
  } finally {
    await dev.stop();
  }
});

test("captures from a disposable preview it starts and stops, leaving a running preview of the app untouched", async () => {
  test.setTimeout(220_000);
  const app = APPS.find(({ name }) => name === "vite-react")!;
  const output = test.info().outputPath("media");
  await mkdir(test.info().outputDir, { recursive: true });
  const dev = await startVite(app, "dev");
  try {
    const { list } = await appFeedback(app, dev);
    const { stderr } = await run(process.execPath, [captureScript, output], { timeout: 180_000 });
    await expectMedia(output);
    const [, pid, root] = /Started a disposable preview at http:\/\/127\.0\.0\.1:\d+\/ \(process (\d+)\) in (.+)$/m.exec(stderr) ?? [];
    expect(root).toBeTruthy();
    expect(() => process.kill(Number(pid), 0)).toThrow();
    await expect(access(dirname(root!))).rejects.toThrow();
    // The app's own preview still runs, and the capture's thread went to the disposable store, not its store.
    expect((await fetch(`${dev.origin}/`)).ok).toBe(true);
    expect(await list()).toEqual([]);
  } finally {
    await dev.stop();
  }
});

for (const app of APPS) {
  test.describe(app.name, () => {
    test("a comment carries the evidence of the window around its send, redacted and masked, and a removed one is not sent", async ({ page }) => {
      const dev = await startVite(app, "dev");
      const root = await projectRoot(app);
      const created: string[] = [];
      let info: DaemonInfo | null = null;
      try {
        // The page's clock runs as usual; the test moves it forward once, to put events outside the window.
        await page.clock.install();
        await page.route(`**${FAILING_PATH}**`, (route) => route.fulfill({ status: 500, contentType: "text/plain", body: RESPONSE_BODY }));
        await page.routeWebSocket(`**${SOCKET_PATH}`, (socket) => socket.onMessage((message) => socket.send(message)));
        await page.goto(`${dev.origin}/`);
        await expect(bar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 20_000 });
        info = await daemonInfo(root);
        const mountedBar = page.locator("iterbar-bar");
        // SvelteKit wraps fetch itself. The bar's browser test checks fetch in an otherwise unmodified page.
        const initialEvidence = await mountedBar.evaluate((element) => ({
          enabled: (element as HTMLElement & { evidence: boolean }).evidence,
          nativeConsole: Function.prototype.toString.call(console.error).includes("[native code]"),
        }));
        expect(initialEvidence).toEqual({ enabled: false, nativeConsole: true });
        await mountedBar.evaluate((element) => {
          (element as HTMLElement & { evidence: boolean }).evidence = true;
        });

        // Before the window: 40 s before the comment.
        await mark(page, "too-early");
        const early = await page.evaluate(() => Date.now());
        await page.clock.setSystemTime(early + 40_000);

        // Inside the window: console messages and page errors holding credentials, a failed request that carries them,
        // one that sends a body, and a WebSocket's traffic.
        await page.evaluate(async ({ path, socketPath, credentials }) => {
          console.error("evidence: in the window", credentials.authorization);
          console.log("evidence: signed in", { user: "ann", authorization: credentials.authorization, cookie: credentials.cookie });
          window.dispatchEvent(new ErrorEvent("error", { message: credentials.cookie, error: new Error(credentials.cookie) }));
          // A rejection whose reason has the error event's own field names.
          void Promise.reject({ kind: "network", source: "error", message: "evidence: rejected", stack: "    at evidence (x:7654321:8765432)", lineno: 7654321 });
          await fetch(`${path}failed`, { headers: { Authorization: credentials.authorization, Cookie: credentials.cookie } });
          await fetch(`${path}posted`, { method: "POST", body: "example-evidence-request-body" });
          await new Promise<void>((resolve, reject) => {
            const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}${socketPath}`);
            socket.onopen = () => socket.send("evidence: socket message");
            socket.onmessage = () => { socket.close(); resolve(); };
            socket.onerror = () => reject(new Error("the routed WebSocket failed"));
          });
        }, { path: FAILING_PATH, socketPath: SOCKET_PATH, credentials: CREDENTIALS });
        // An uncaught error from a page script (the page's timers are the test's clock, which reports their errors itself).
        // Its message holds an address with a location-like suffix and a line shaped like a V8 frame.
        const uncaughtMessage = `evidence: uncaught ${CREDENTIALS.authorization} evidence@example.test:7654322:8765433\n    at evidence (x:7654323:8765434)`;
        await page.addScriptTag({ content: `throw new Error(${JSON.stringify(uncaughtMessage)});` });

        await pickAndWrite(page, "#hero", "evidence: sent with it");
        const posted = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/feedback");
        await bar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
        // Inside the window too: within 5 s after sending.
        await mark(page, "just-after-sending");
        const item = await storedItem(info, "evidence: sent with it");
        created.push(item.id);

        const { file, text } = await evidenceOf(info, item);
        // catchfn's evidence events v1, oldest first, in a window from 30 s before sending to 5 s after.
        for (const event of file.events) expect(validateEvidenceEvent(event), JSON.stringify(event)).toEqual([]);
        expect(file.window.end - file.window.start).toBe(35_000);
        expect(item.evidence!.window).toEqual({
          start: new Date(file.window.start).toISOString(), end: new Date(file.window.end).toISOString(), eventCount: file.events.length,
        });
        expect(item.evidence!.attachment).toMatchObject({ kind: "evidence", mediaType: "application/json" });
        const timestamps = file.events.map((event) => event.timestamp as number);
        expect(timestamps).toEqual([...timestamps].sort((a, b) => a - b));
        for (const timestamp of timestamps) {
          expect(timestamp).toBeGreaterThanOrEqual(file.window.start);
          expect(timestamp).toBeLessThanOrEqual(file.window.end);
        }

        // The console messages and page errors in the window, every value the page wrote masked whole.
        expect(new Set(file.events.map((event) => event.kind))).toEqual(new Set(["console", "error", "network", "websocket"]));
        const logged = file.events.filter((event) => event.kind === "console");
        expect(logged.map(({ level, args }) => [level, args])).toEqual([["error", [MASKED, MASKED]], ["log", [MASKED, MASKED]]]);
        const errors = file.events.filter((event) => event.kind === "error");
        expect(errors.map((event) => String(event.source)).sort((a, b) => a.localeCompare(b))).toEqual(["error", "error", "unhandledrejection"]);
        for (const event of errors) {
          expect(event.message).toBe(MASKED);
          // Chromium writes V8 stacks, which are masked whole.
          for (const field of ["name", "value", "filename", "stack"]) if (field in event) expect(event[field]).toBe(MASKED);
        }
        // No number the page wrote is kept: the locations are the browser's own.
        for (const event of errors) {
          const stack = typeof event.stack === "string" ? event.stack : "";
          const locations = [event.lineno, event.colno, ...stack.split(/[\n:]/).filter((part) => /^\d+$/.test(part)).map(Number)];
          for (const planted of [7654321, 8765432, 7654322, 8765433, 7654323, 8765434]) expect(locations).not.toContain(planted);
        }
        for (const raw of ["evidence: in the window", "evidence: signed in", "evidence: uncaught", "evidence: rejected", "evidence@example.test"]) {
          expect(text).not.toContain(raw);
        }
        // The console and error events without their times and capture order, which hold digits of their own.
        const pageText = JSON.stringify([...logged, ...errors].map((event) =>
          Object.fromEntries(Object.entries(event).filter(([key]) => key !== "seq" && key !== "timestamp"))));
        expect(pageText).not.toMatch(/ann|765432|876543|evidence|example|@/);
        // The request that posted the comment held none of them either.
        const request = (await posted).postDataBuffer()?.toString("latin1") ?? "";
        expect(request).toContain("evidence: sent with it");
        for (const raw of ["evidence: in the window", "evidence: signed in", "evidence: uncaught", "evidence: rejected", "example-evidence-token", "example-evidence-cookie"]) {
          expect(request).not.toContain(raw);
        }
        expect(marks(file)).toEqual(["failed", "posted", "just-after-sending"]);
        const sockets = file.events.filter((event) => event.kind === "websocket" && String(event.url).includes(SOCKET_PATH));
        // Playwright answers the socket from the page, with events catchfn does not trust, so the page's send is recorded:
        // its size, never its payload.
        expect(sockets).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: "message", direction: "sent", size: "evidence: socket message".length }),
        ]));
        // Never a request or response body.
        expect(text).not.toContain("example-evidence-request-body");
        expect(text).not.toContain(RESPONSE_BODY);
        expect(text).not.toContain("evidence: socket message");
        const requests = file.events.filter((event) => event.kind === "network" && String(event.url).endsWith(`${FAILING_PATH}failed`));
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({ transport: "fetch", method: "GET", status: 500 });
        expect(String(requests[0]!.url)).toContain(`${FAILING_PATH}failed`);
        // Authorization and Cookie are recorded, with their values redacted; the values appear nowhere in the file.
        const headers = Object.fromEntries(Object.entries(requests[0]!.requestHeaders as Record<string, string>)
          .map(([name, value]) => [name.toLowerCase(), value]));
        expect(headers).toMatchObject({ authorization: "[REDACTED]", cookie: "[REDACTED]" });
        expect(text).not.toContain("example-evidence-token");
        expect(text).not.toContain("example-evidence-cookie");
        // Nothing from before the window, and none of the bar's own traffic to its daemon.
        expect(text).not.toContain("too early");
        expect(text).not.toContain("too-early");
        expect(text).not.toContain(`${info.host}:${info.port}`);

        // Drafts: the window opens when Send all is pressed, however long after the drafts were added, and a draft
        // whose evidence the user removes in the tray is stored without any.
        await page.keyboard.press("Escape");
        await pickAndWrite(page, "#pricing", "evidence: draft sent with it");
        await bar(page, "[data-role=composer-text]").press("Control+Enter");
        await pickAndWrite(page, "#hero", "evidence: removed before sending");
        await bar(page, "[data-role=composer-text]").press("Control+Enter");
        await mark(page, "when-the-drafts-were-added");
        await page.keyboard.press("Escape");
        await page.clock.setSystemTime(await page.evaluate(() => Date.now() + 40_000));
        await mark(page, "just-before-send-all");
        await bar(page, "[data-role=inbox-toggle]").click();
        await bar(page, "[data-role=drafts-tab]").click();
        const rows = bar(page, ".draft");
        await expect(rows.nth(0).locator("[data-role=draft-evidence]")).toContainText("Evidence attached when sent:");
        await rows.nth(1).locator("[data-role=draft-evidence-remove]").click();
        await expect(rows.nth(1).locator("[data-role=draft-evidence]")).toHaveText("No evidence attached");
        const pressedAt = await page.evaluate(() => Date.now());
        await bar(page, "[data-role=drafts-send]").click();
        await mark(page, "just-after-send-all");
        // After the window's last 5 s, before the drafts are posted: left out.
        await page.clock.setSystemTime(pressedAt + 6_000);
        await mark(page, "too-late");

        const draft = await storedItem(info, "evidence: draft sent with it");
        created.push(draft.id);
        const draftEvidence = await evidenceOf(info, draft);
        expect(draftEvidence.file.window.start).toBeGreaterThanOrEqual(pressedAt - 30_000);
        expect(draftEvidence.file.window.end - draftEvidence.file.window.start).toBe(35_000);
        expect(marks(draftEvidence.file)).toEqual(["just-before-send-all", "just-after-send-all"]);
        const removed = await storedItem(info, "evidence: removed before sending");
        created.push(removed.id);
        expect(removed.evidence).toBeNull();
      } finally {
        // The example's store keeps nothing from this test.
        for (const id of created) if (info) await daemonFetch(info, `/feedback/${id}`, "DELETE");
        await dev.stop();
      }
    });
  });
}
