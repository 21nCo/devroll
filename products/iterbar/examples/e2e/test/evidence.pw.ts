import { readFile } from "node:fs/promises";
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
import { APPS, projectRoot, startVite } from "./support/apps.js";

// The bar in each example app's vite dev attaches the console, network and error evidence of the 30 s before and 5 s
// after a comment is sent (Send, or Send all for drafts) to the item the real daemon stores, in catchfn's evidence event
// v1 format, with Authorization and Cookie values redacted; a draft whose evidence the user removed is stored without it.

/** Credentials the page sends with a failed request, built here so no literal looks like a real one. */
const CREDENTIALS = { authorization: ["Bearer", "example-evidence-token"].join(" "), cookie: ["session", "example-evidence-cookie"].join("=") };

/** Requests the page makes that this test answers itself: `/__evidence/<name>` fails with a 500. */
const FAILING_PATH = "/__evidence/";

interface EvidenceFile {
  schemaVersion: number;
  window: { start: number; end: number };
  omittedEvents: number;
  events: Record<string, unknown>[];
}

const bar = (page: Page, selector: string) => page.locator("iterbar-bar").locator(selector);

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

for (const app of APPS) {
  test.describe(app.name, () => {
    test("a comment carries the console and network evidence of the window around its send, redacted, and a removed one is not sent", async ({ page }) => {
      const dev = await startVite(app, "dev");
      const root = await projectRoot(app);
      const created: string[] = [];
      let info: DaemonInfo | null = null;
      try {
        // The page's clock runs as usual; the test moves it forward once, to put events outside the window.
        await page.clock.install();
        await page.route(`**${FAILING_PATH}**`, (route) => route.fulfill({ status: 500, contentType: "text/plain", body: "failed" }));
        await page.goto(`${dev.origin}/`);
        await expect(bar(page, "[data-role=status]")).toHaveText("Connected", { timeout: 20_000 });
        info = await daemonInfo(root);

        // Before the window: 40 s before the comment.
        await page.evaluate(async (path) => {
          console.error("evidence: too early");
          await fetch(`${path}too-early`);
        }, FAILING_PATH);
        const early = await page.evaluate(() => Date.now());
        await page.clock.setSystemTime(early + 40_000);

        // Inside the window: an error, a log of an object holding credentials, and a failed request that carries them.
        await page.evaluate(async ({ path, credentials }) => {
          console.error("evidence: in the window");
          console.log("evidence: signed in", { user: "ann", authorization: credentials.authorization, cookie: credentials.cookie });
          await fetch(`${path}failed`, { headers: { Authorization: credentials.authorization, Cookie: credentials.cookie } });
        }, { path: FAILING_PATH, credentials: CREDENTIALS });

        await pickAndWrite(page, "#hero", "evidence: sent with it");
        await bar(page, "[data-role=composer-text]").press("Control+Shift+Enter");
        // Inside the window too: within 5 s after sending.
        await page.evaluate(() => console.error("evidence: just after sending"));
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

        const consoleErrors = file.events.filter((event) => event.kind === "console" && event.level === "error")
          .map((event) => (event.args as unknown[])[0]);
        expect(consoleErrors).toEqual(["evidence: in the window", "evidence: just after sending"]);
        // A logged object keeps its other members; its credentials are redacted.
        const signedIn = file.events.find((event) => event.kind === "console" && (event.args as unknown[])[0] === "evidence: signed in");
        expect(signedIn?.args).toEqual(["evidence: signed in", { user: "ann", authorization: "[REDACTED]", cookie: "[REDACTED]" }]);
        const requests = file.events.filter((event) => event.kind === "network" && String(event.url).includes(FAILING_PATH));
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
        await page.evaluate(() => console.error("evidence: when the drafts were added"));
        await page.keyboard.press("Escape");
        await page.clock.setSystemTime(await page.evaluate(() => Date.now() + 40_000));
        await page.evaluate(() => console.error("evidence: just before Send all"));
        await bar(page, "[data-role=inbox-toggle]").click();
        await bar(page, "[data-role=drafts-tab]").click();
        const rows = bar(page, ".draft");
        await expect(rows.nth(0).locator("[data-role=draft-evidence]")).toContainText("Evidence attached when sent:");
        await rows.nth(1).locator("[data-role=draft-evidence-remove]").click();
        await expect(rows.nth(1).locator("[data-role=draft-evidence]")).toHaveText("No evidence attached");
        const pressedAt = await page.evaluate(() => Date.now());
        await bar(page, "[data-role=drafts-send]").click();
        await page.evaluate(() => console.error("evidence: just after Send all"));
        // After the window's last 5 s, before the drafts are posted: left out.
        await page.clock.setSystemTime(pressedAt + 6_000);
        await page.evaluate(() => console.error("evidence: too late"));

        const draft = await storedItem(info, "evidence: draft sent with it");
        created.push(draft.id);
        const draftEvidence = await evidenceOf(info, draft);
        expect(draftEvidence.file.window.start).toBeGreaterThanOrEqual(pressedAt - 30_000);
        expect(draftEvidence.file.window.end - draftEvidence.file.window.start).toBe(35_000);
        expect(draftEvidence.file.events.filter((event) => event.kind === "console").map((event) => (event.args as unknown[])[0]))
          .toEqual(["evidence: just before Send all", "evidence: just after Send all"]);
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
