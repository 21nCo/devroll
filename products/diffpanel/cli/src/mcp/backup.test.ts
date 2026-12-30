import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ReviewRequest } from "diffpanel";
import { describe, expect, it } from "vitest";
import { exportAndNotify, exportOnSubmit } from "../export/backup.js";
import { runExport } from "../export/export-command.js";
import type { ExportRenderer } from "../export/export.js";
import { clock, mondayBundle, renderer, reportId } from "../export/fixture.js";
import { startReviewDaemon, stopReviewDaemon } from "../serve/index.js";
import { DaemonClient } from "./daemon-client.js";
import { createDiffpanelMcpServer } from "./server.js";

const EXPORTED_AT = "2026-12-20T09:21:00.000Z";
const DECISIONS_ONLY_ID = "rollout-decisions-only";

function decisionsOnlyFixture(): ReviewRequest {
  return {
    schema: "diffpanel.review/1",
    reviewId: DECISIONS_ONLY_ID,
    revision: 1,
    title: "Rollout decisions",
    ask: "Approve the two rollout steps.",
    requestedBy: { agent: "Test operator" },
    createdAt: "2026-12-20T08:00:00Z",
    groups: [{ id: "rollout", title: "Rollout" }],
    items: ["alpha", "beta"].map((id) => ({
      id,
      group: "rollout",
      title: `Step ${id}`,
      summary: `Run step ${id}.`,
      actions: [
        { id: "run", kind: "accept", label: "Run", outcome: `Run ${id} now.` },
        { id: "skip", kind: "later", label: "Skip", outcome: `Skip ${id}.` },
      ],
      recommended: "run",
      recommendationReason: "Checks are green.",
      comment: { requiredFor: ["skip"] },
      basis: [],
    })),
  };
}

type JsonObject = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Harness {
  home: string;
  bundle: ReviewRequest;
  invoke: (tool: string, args?: JsonObject, signal?: AbortSignal) => Promise<CallToolResult>;
  tool: (tool: string, args?: JsonObject) => Promise<JsonObject>;
  toolError: (tool: string, args?: JsonObject) => Promise<JsonObject>;
  api: (reviewId: string, action: string, body?: JsonObject) => Promise<Response>;
}

async function withBackupHarness(
  body: (harness: Harness) => Promise<void>,
  options: { loadRenderer?: () => Promise<ExportRenderer> } = {},
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "diffpanel-backup-mcp-"));
  const bundle = await mondayBundle();
  const unexpected: unknown[] = [];
  const daemon = await startReviewDaemon({
    home,
    port: 0,
    renderer: options.loadRenderer ?? renderer,
    now: clock(EXPORTED_AT),
  });
  const mcp = createDiffpanelMcpServer({ home, onError: (error) => unexpected.push(error) });
  const client = new Client({ name: "diffpanel-backup-harness", version: "1.0.0" });
  const [cSide, sSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.server.connect(sSide), client.connect(cSide)]);
  const invoke = (name: string, args: JsonObject = {}, signal?: AbortSignal) =>
    client.callTool({ name, arguments: args }, undefined, signal ? { signal } : undefined) as Promise<CallToolResult>;
  const tool = async (name: string, args: JsonObject = {}) => {
    const res = await invoke(name, args);
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    return res.structuredContent as JsonObject;
  };
  const toolError = async (name: string, args: JsonObject = {}) => {
    const res = await invoke(name, args);
    expect(res.isError).toBe(true);
    return (res.structuredContent as JsonObject).error;
  };
  const api = (reviewId: string, action: string, payload: JsonObject = {}) =>
    fetch(`${daemon.url}/api/reviews/${encodeURIComponent(reviewId)}/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8_000),
    });
  try {
    await body({ home, bundle, invoke, tool, toolError, api });
  } finally {
    await client.close();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
    expect(unexpected).toEqual([]);
  }
}

describe("Diffpanel backup events and MCP backup_status", () => {
  it.skipIf(process.platform === "win32").each(["directly", "by MCP"])(
    "reports exports using the configured home spelling when the daemon starts %s",
    async (startup) => {
      const root = await mkdtemp(join(tmpdir(), "diffpanel-backup-alias-"));
      const library = join(root, "library");
      const home = join(root, "configured-library");
      try {
        await mkdir(library);
        await symlink(library, home);
        if (startup === "directly") await startReviewDaemon({ home, port: 0, renderer });
        const client = new DaemonClient({
          home,
          daemonCommand: { command: process.execPath, args: [resolve("dist/index.js"), "serve", "--port", "0"] },
        });
        const bundle = await mondayBundle();
        const collection = "/api/reviews";
        const review = `${collection}/${encodeURIComponent(bundle.reviewId)}`;
        await client.request("POST", collection, bundle);
        const { paths } = await client.request("POST", `${review}/export`, { revision: 1 }) as {
          paths: { html: string; json: string };
        };
        for (const path of [paths.html, paths.json]) {
          expect(path).toBe(join(home, "exports", basename(path)));
          await expect(access(path)).resolves.toBeUndefined();
        }
        await expect(client.request("GET", review)).resolves.toMatchObject({ lastExport: { paths } });
      } finally {
        await stopReviewDaemon(home);
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("releases wait_for_decisions with both paths when an export is written over HTTP or CLI", () =>
    withBackupHarness(async ({ home, bundle, tool, api }) => {
      await tool("publish_review", { request: bundle });
      const { cursor } = await tool("wait_for_decisions", { reviewId: bundle.reviewId });

      // Whole-review export over HTTP wakes a waiting agent with both paths and updates lastExport.
      const waiting = tool("wait_for_decisions", { reviewId: bundle.reviewId, cursor, timeoutSeconds: 15 });
      await sleep(250);
      const written = await api(bundle.reviewId, "export", { revision: 1 });
      expect(written.status).toBe(200);
      const exportBody = await written.json() as { paths: { html: string; json: string } };

      const woken = await waiting;
      expect(woken.outcome).toBe("events");
      expect(woken.events).toMatchObject([{
        kind: "export_ready",
        reviewId: bundle.reviewId,
        revision: 1,
        scope: { kind: "review" },
        paths: exportBody.paths,
      }]);
      expect(woken.lastExport).toMatchObject({ revision: 1, scope: { kind: "review" }, paths: exportBody.paths });

      // Single-report export via `diffpanel export` CLI also wakes a waiting agent with report scope and paths.
      const nextWait = tool("wait_for_decisions", { reviewId: bundle.reviewId, cursor: woken.cursor, timeoutSeconds: 15 });
      await sleep(250);
      const output = await runExport({ reviewId: bundle.reviewId, report: reportId }, { home, renderer, now: clock(EXPORTED_AT) });
      const [htmlPath, jsonPath] = output.trimEnd().split("\n");

      const reportWoken = await nextWait;
      expect(reportWoken.outcome).toBe("events");
      expect(reportWoken.events).toMatchObject([{
        kind: "export_ready",
        reviewId: bundle.reviewId,
        revision: 1,
        itemId: reportId,
        scope: { kind: "report", itemId: reportId },
        paths: { html: htmlPath, json: jsonPath },
      }]);
    }));

  it("returns both submitted and export_ready in one wait even when export crosses the SSE poll boundary", async () => {
    const baseRenderer = await renderer();
    const slowRenderer = async (): Promise<ExportRenderer> => {
      await sleep(350);
      return baseRenderer;
    };
    await withBackupHarness(async ({ home, bundle, tool, api }) => {
      await tool("publish_review", { request: bundle });
      expect((await api(bundle.reviewId, "accept-rest", { revision: 1 })).status).toBe(200);
      const { cursor } = await tool("wait_for_decisions", { reviewId: bundle.reviewId });

      const waiting = tool("wait_for_decisions", { reviewId: bundle.reviewId, cursor, timeoutSeconds: 15 });
      await sleep(250);
      const submitResponse = await api(bundle.reviewId, "submit", { revision: 1 });
      expect(submitResponse.status).toBe(200);

      const woken = await waiting;
      const expectedPaths = {
        html: join(home, "exports", `${bundle.reviewId}-r1.html`),
        json: join(home, "exports", `${bundle.reviewId}-r1.json`),
      };
      expect(woken.events.map((event: JsonObject) => event.kind)).toEqual(["submitted", "export_ready"]);
      expect(woken.events[1]).toMatchObject({
        kind: "export_ready",
        reviewId: bundle.reviewId,
        revision: 1,
        scope: { kind: "review" },
        paths: expectedPaths,
      });
      expect(woken.lastExport).toMatchObject({ revision: 1, scope: { kind: "review" }, paths: expectedPaths });
      await expect(access(expectedPaths.html)).resolves.toBeUndefined();
      await expect(access(expectedPaths.json)).resolves.toBeUndefined();
    }, { loadRenderer: slowRenderer });
  });

  it("exports the committed Submit snapshot and returns the Submit cursor even if reopened during export", async () => {
    const baseRenderer = await renderer();
    let releaseRenderer!: () => void;
    let rendererStarted!: () => void;
    const started = new Promise<void>((resolve) => { rendererStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseRenderer = resolve; });
    const gatedRenderer = async (): Promise<ExportRenderer> => {
      rendererStarted();
      await gate;
      return baseRenderer;
    };
    await withBackupHarness(async ({ home, bundle, tool, api }) => {
      await tool("publish_review", { request: bundle });
      expect((await api(bundle.reviewId, "accept-rest", { revision: 1 })).status).toBe(200);

      const submitPromise = api(bundle.reviewId, "submit", { revision: 1 });
      await started;
      // Reopen while the automatic Submit export is still rendering.
      const reopenResponse = await api(bundle.reviewId, "reopen", { revision: 1 });
      expect(reopenResponse.status).toBe(200);
      const reopened = await reopenResponse.json() as { cursor: number; state: string };
      expect(reopened.state).toBe("open");

      releaseRenderer();
      const submitResponse = await submitPromise;
      expect(submitResponse.status).toBe(200);
      const submitted = await submitResponse.json() as { cursor: number; state: string };
      expect(submitted.state).toBe("submitted");
      // Submit's returned cursor must stay behind the concurrent reopen event.
      expect(submitted.cursor).toBeLessThan(reopened.cursor);

      // The bundle exported by Submit must hold the committed submitted decisions, not the reopened state.
      const exportedJson = JSON.parse(await readFile(join(home, "exports", `${bundle.reviewId}-r1.json`), "utf8")) as {
        decisions: { state: string };
      };
      expect(exportedJson.decisions.state).toBe("submitted");
    }, { loadRenderer: gatedRenderer });
  });

  it("ignores a concurrent single-report export during Submit, keeps cancelled peeks side-effect-free, and drops superseded Submit exports", async () => {
    const baseRenderer = await renderer();
    let submitRenderCount = 0;
    let releaseFirstSubmit!: () => void;
    let firstSubmitStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { firstSubmitStarted = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirstSubmit = resolve; });
    const controlledRenderer = async (): Promise<ExportRenderer> => {
      submitRenderCount += 1;
      if (submitRenderCount === 1) {
        firstSubmitStarted();
        await firstGate;
      }
      return baseRenderer;
    };

    // 1) A single-report export during Submit does not satisfy the Submit export_ready check prematurely.
    await withBackupHarness(async ({ bundle, tool, api }) => {
      await tool("publish_review", { request: bundle });
      expect((await api(bundle.reviewId, "accept-rest", { revision: 1 })).status).toBe(200);
      const { cursor } = await tool("wait_for_decisions", { reviewId: bundle.reviewId });

      const waiting = tool("wait_for_decisions", { reviewId: bundle.reviewId, cursor, timeoutSeconds: 15 });
      await sleep(200);
      const submitReq = api(bundle.reviewId, "submit", { revision: 1 });
      await firstStarted;
      // Complete a single-report export while the Submit whole-review export is still blocked.
      expect((await api(bundle.reviewId, "export", { revision: 1, reportId })).status).toBe(200);
      await sleep(250);
      releaseFirstSubmit();
      expect((await submitReq).status).toBe(200);

      const woken = await waiting;
      expect(woken.events.map((event: JsonObject) => event.kind)).toEqual(["submitted", "export_ready", "export_ready"]);
      expect(woken.events[1]).toMatchObject({ kind: "export_ready", scope: { kind: "report", itemId: reportId } });
      expect(woken.events[2]).toMatchObject({
        kind: "export_ready", scope: { kind: "review" }, sourceSubmitSequence: woken.events[0].sequence,
      });
    }, { loadRenderer: controlledRenderer });

    // 2) Stalled first Submit followed by reopen + change + second Submit must never let Submit #1 overwrite Submit #2.
    submitRenderCount = 0;
    let firstStarted2!: () => void;
    let releaseFirst2!: () => void;
    const started2 = new Promise<void>((resolve) => { firstStarted2 = resolve; });
    const gate2 = new Promise<void>((resolve) => { releaseFirst2 = resolve; });
    const secondGatedRenderer = async (): Promise<ExportRenderer> => {
      submitRenderCount += 1;
      if (submitRenderCount === 1) {
        firstStarted2();
        await gate2;
      }
      return baseRenderer;
    };
    await withBackupHarness(async ({ home, bundle, tool, api }) => {
      const decisionItem = bundle.items.find((item) => item.type !== "report")!;
      await tool("publish_review", { request: bundle });
      expect((await api(bundle.reviewId, "accept-rest", { revision: 1 })).status).toBe(200);

      const submit1 = api(bundle.reviewId, "submit", { revision: 1 });
      await started2;

      expect((await api(bundle.reviewId, "reopen", { revision: 1 })).status).toBe(200);
      const altAction = decisionItem.actions.find((action) => action.id !== decisionItem.recommended)!;
      expect((await api(bundle.reviewId, "change", {
        revision: 1, itemId: decisionItem.id, actionId: altAction.id, comment: "Changed before second submit",
      })).status).toBe(200);
      const submit2Resp = await api(bundle.reviewId, "submit", { revision: 1 });
      expect(submit2Resp.status).toBe(200);
      const submit2 = await submit2Resp.json() as { cursor: number };

      // Release stalled Submit #1; it must not overwrite Submit #2's bundle or lastExport.
      releaseFirst2();
      expect((await submit1).status).toBe(200);

      const exportedJson = JSON.parse(await readFile(join(home, "exports", `${bundle.reviewId}-r1.json`), "utf8")) as {
        decisions: { decisions: Array<{ itemId: string; actionId: string }> };
      };
      expect(exportedJson.decisions.decisions.find((entry) => entry.itemId === decisionItem.id)?.actionId).toBe(altAction.id);
      const latest = await tool("get_decisions", { reviewId: bundle.reviewId });
      expect(latest.lastExport).toMatchObject({ sourceSubmitSequence: submit2.cursor });
    }, { loadRenderer: secondGatedRenderer });

    // 3) Read decision A, change to B and submit while export stalls, cancel wait during grace -> mark_applied still rejects with decision_changed.
    let peekStarted!: () => void;
    let releasePeek!: () => void;
    const peekGateStarted = new Promise<void>((resolve) => { peekStarted = resolve; });
    const peekGate = new Promise<void>((resolve) => { releasePeek = resolve; });
    await withBackupHarness(async ({ bundle, invoke, tool, toolError, api }) => {
      const decisionItem = bundle.items.find((item) => item.type !== "report")!;
      await tool("publish_review", { request: bundle });
      expect((await api(bundle.reviewId, "accept-rest", { revision: 1 })).status).toBe(200);
      const { cursor } = await tool("wait_for_decisions", { reviewId: bundle.reviewId });

      const altAction = decisionItem.actions.find((action) => action.id !== decisionItem.recommended)!;
      expect((await api(bundle.reviewId, "change", {
        revision: 1, itemId: decisionItem.id, actionId: altAction.id, comment: "Switch to B",
      })).status).toBe(200);
      const submitReq = api(bundle.reviewId, "submit", { revision: 1 });
      await peekGateStarted;

      const controller = new AbortController();
      const waitDuringGrace = invoke("wait_for_decisions", { reviewId: bundle.reviewId, cursor, timeoutSeconds: 15 }, controller.signal)
        .catch(() => undefined);
      await sleep(450);
      controller.abort();
      await waitDuringGrace;

      expect(await toolError("mark_applied", { reviewId: bundle.reviewId, itemId: decisionItem.id }))
        .toMatchObject({ code: "decision_changed" });
      releasePeek();
      expect((await submitReq).status).toBe(200);
    }, {
      loadRenderer: async () => {
        peekStarted();
        await peekGate;
        return baseRenderer;
      },
    });
  });

  it("swallows a store read failure inside exportOnSubmit so Submit never fails after commit", async () => {
    const reported: unknown[] = [];
    const failingStore = {
      getReview: async () => { throw new Error("store closed"); },
    };
    const result = await exportOnSubmit(
      failingStore,
      { renderer, now: clock(EXPORTED_AT), directory: "/unused", onError: (error) => reported.push(error) },
      "any-review",
      1,
      { schema: "diffpanel.decisions/1", reviewId: "any-review", revision: 1, snapshot: "0".repeat(64), state: "submitted", submittedAt: EXPORTED_AT, decisions: [], open: [], stale: [], summary: "0 of 0 decided" },
    );
    expect(result).toBeUndefined();
    expect(reported).toHaveLength(1);
  });

  it("renders a queued export from the review as stored when its publication turn comes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "diffpanel-queued-export-"));
    try {
      const request = await mondayBundle();
      const decisions = (state: "open" | "submitted") => ({
        schema: "diffpanel.decisions/1", reviewId: request.reviewId, revision: 1, snapshot: "0".repeat(64), state,
        ...(state === "submitted" ? { submittedAt: EXPORTED_AT } : {}), decisions: [], open: [], stale: [], summary: "0 of 0 decided",
      }) as unknown as import("diffpanel").ReviewDecisions;
      let stored = decisions("open");
      const source = { getReview: async () => ({ request, decisions: stored }) };
      let releaseTurn!: () => void;
      const turn = new Promise<void>((resolve) => { releaseTurn = resolve; });
      const queued = exportAndNotify(source, { renderer, now: clock(EXPORTED_AT), directory }, { reviewId: request.reviewId }, {
        serializePublish: async (task) => { await turn; return task(); },
      });
      await sleep(10);
      stored = decisions("submitted");
      releaseTurn();
      const written = await queued;
      const json = JSON.parse(await readFile(written!.paths.json, "utf8")) as JsonObject;
      expect(json.decisions.state).toBe("submitted");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not write an export or emit export_ready on Submit for a review without reports", () =>
    withBackupHarness(async ({ home, tool, api }) => {
      const request = decisionsOnlyFixture();
      await tool("publish_review", { request });
      expect((await api(request.reviewId, "accept-rest", { revision: 1 })).status).toBe(200);
      const { cursor } = await tool("wait_for_decisions", { reviewId: request.reviewId });

      expect((await api(request.reviewId, "submit", { revision: 1 })).status).toBe(200);
      const woken = await tool("wait_for_decisions", { reviewId: request.reviewId, cursor, timeoutSeconds: 10 });
      expect(woken.events.map((event: JsonObject) => event.kind)).toEqual(["submitted"]);

      const after = await tool("wait_for_decisions", { reviewId: request.reviewId, cursor: woken.cursor, timeoutSeconds: 1 });
      expect(after).toMatchObject({ outcome: "timeout", events: [] });
      await expect(readdir(join(home, "exports"))).rejects.toMatchObject({ code: "ENOENT" });
    }));

  it("stores backup_status steps in order, returns the latest in get_decisions, and does not wake wait_for_decisions", () =>
    withBackupHarness(async ({ home, bundle, tool }) => {
      await tool("publish_review", { request: bundle });
      expect((await tool("get_decisions", { reviewId: bundle.reviewId })).backup).toBeNull();

      const { cursor } = await tool("wait_for_decisions", { reviewId: bundle.reviewId });
      const waiting = tool("wait_for_decisions", { reviewId: bundle.reviewId, cursor, timeoutSeconds: 2 });
      await sleep(200);

      const rowUrl = "https://example.invalid/artifacts/monday-2026-12-14";
      const s1 = await tool("backup_status", { reviewId: bundle.reviewId, revision: 1, step: "uploading", note: "Uploading 2 files" });
      expect(s1).toMatchObject({ reviewId: bundle.reviewId, revision: 1, step: "uploading", note: "Uploading 2 files" });
      expect((await tool("get_decisions", { reviewId: bundle.reviewId })).backup).toMatchObject({
        revision: 1, step: "uploading", note: "Uploading 2 files",
      });

      const s2 = await tool("backup_status", { reviewId: bundle.reviewId, revision: 1, step: "uploaded", url: rowUrl });
      expect(s2).toMatchObject({ reviewId: bundle.reviewId, revision: 1, step: "uploaded", url: rowUrl });
      expect((await tool("get_decisions", { reviewId: bundle.reviewId })).backup).toMatchObject({
        revision: 1, step: "uploaded", url: rowUrl,
      });

      const s3 = await tool("backup_status", { reviewId: bundle.reviewId, revision: 1, step: "summary_written" });
      expect(s3).toMatchObject({ reviewId: bundle.reviewId, revision: 1, step: "summary_written", url: rowUrl });
      expect((await tool("get_decisions", { reviewId: bundle.reviewId })).backup).toMatchObject({
        revision: 1, step: "summary_written", url: rowUrl,
      });

      const s4 = await tool("backup_status", {
        reviewId: bundle.reviewId, revision: 1, step: "failed", note: "Destination database not found",
      });
      expect(s4).toMatchObject({
        reviewId: bundle.reviewId, revision: 1, step: "failed", failedStage: "summary",
        note: "Destination database not found", url: rowUrl,
      });
      expect((await tool("get_decisions", { reviewId: bundle.reviewId })).backup).toMatchObject({
        revision: 1, step: "failed", failedStage: "summary", note: "Destination database not found", url: rowUrl,
      });

      // None of the agent's own backup_status events woke wait_for_decisions.
      const waitResult = await waiting;
      expect(waitResult).toMatchObject({
        outcome: "timeout",
        events: [],
        cursor,
        backup: { revision: 1, step: "failed", failedStage: "summary", note: "Destination database not found", url: rowUrl },
      });

      // Verify all four backup_status events were persisted in exact sequence order.
      const store = await ReviewStore.open(home);
      try {
        const events = await store.listEvents(bundle.reviewId, 0, 100);
        expect(events.filter((event) => event.kind === "backup_status").map((event) => event.step)).toEqual([
          "uploading", "uploaded", "summary_written", "failed",
        ]);
      } finally {
        await store.close();
      }
    }));

  it("refuses unknown steps, unsafe or malformed URLs, unknown reviews and nonexistent revisions", () =>
    withBackupHarness(async ({ bundle, invoke, tool, toolError, api }) => {
      await tool("publish_review", { request: bundle });

      // Unknown step refused by MCP tool schema validation.
      const badStep = await invoke("backup_status", { reviewId: bundle.reviewId, revision: 1, step: "done" });
      expect(badStep.isError).toBe(true);

      // Unknown step also refused directly by the daemon HTTP endpoint.
      const badHttpStep = await api(bundle.reviewId, "backup-status", { revision: 1, step: "done" });
      expect(badHttpStep.status).toBe(400);

      // Unsafe or malformed URLs refused consistently via core's httpUrl schema.
      for (const url of [
        "javascript:alert(1)",
        "file:///tmp/x",
        "not-a-url",
        "https:example.invalid/backup",
        " https://example.invalid/backup ",
      ]) {
        expect(await toolError("backup_status", { reviewId: bundle.reviewId, revision: 1, step: "uploaded", url }))
          .toMatchObject({ code: "invalid_request" });
      }

      // Missing review or revision refused.
      expect(await toolError("backup_status", { reviewId: "missing-review", revision: 1, step: "uploading" }))
        .toMatchObject({ code: "review_not_found" });
      expect(await toolError("backup_status", { reviewId: bundle.reviewId, revision: 9, step: "uploading" }))
        .toMatchObject({ code: "invalid_revision" });
    }));
});
