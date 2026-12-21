import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runExport } from "../export/export-command.js";
import { clock, mondayBundle, renderer, reportId } from "../export/fixture.js";
import { startReviewDaemon } from "../serve/index.js";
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

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("Diffpanel backup events and MCP backup_status", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
  let client: Client;
  let bundle: ReviewRequest;
  const unexpected: unknown[] = [];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-backup-mcp-"));
    bundle = await mondayBundle();
    daemon = await startReviewDaemon({ home, port: 0, renderer, now: clock(EXPORTED_AT) });
    const server = createDiffpanelMcpServer({ home, onError: (error) => unexpected.push(error) });
    client = new Client({ name: "diffpanel-backup-test", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverSide), client.connect(clientSide)]);
  });

  afterEach(async () => {
    await client.close();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
    expect(unexpected.splice(0)).toEqual([]);
  });

  async function call(name: string, args: Body = {}): Promise<CallToolResult> {
    return await client.callTool({ name, arguments: args }) as CallToolResult;
  }

  async function ok(name: string, args: Body = {}): Promise<Body> {
    const result = await call(name, args);
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as Body;
  }

  async function errorOf(name: string, args: Body = {}): Promise<Body> {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    return (result.structuredContent as Body).error;
  }

  async function post(reviewId: string, action: string, body: Body = {}): Promise<Response> {
    return fetch(`${daemon.url}/api/reviews/${encodeURIComponent(reviewId)}/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
  }

  it("releases wait_for_decisions with both paths when an export is written over HTTP or CLI", async () => {
    await ok("publish_review", { request: bundle });
    const { cursor } = await ok("wait_for_decisions", { reviewId: bundle.reviewId });

    // Whole-review export over HTTP wakes a waiting agent with both paths.
    const waiting = ok("wait_for_decisions", { reviewId: bundle.reviewId, cursor, timeoutSeconds: 15 });
    await sleep(250);
    const written = await post(bundle.reviewId, "export", { revision: 1 });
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

    // Single-report export via `diffpanel export` CLI also wakes a waiting agent with report scope and paths.
    const nextWait = ok("wait_for_decisions", { reviewId: bundle.reviewId, cursor: woken.cursor, timeoutSeconds: 15 });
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
  });

  it("writes the bundle export and emits export_ready on Submit for a review with reports", async () => {
    await ok("publish_review", { request: bundle });
    expect((await post(bundle.reviewId, "accept-rest", { revision: 1 })).status).toBe(200);
    const { cursor } = await ok("wait_for_decisions", { reviewId: bundle.reviewId });

    const waiting = ok("wait_for_decisions", { reviewId: bundle.reviewId, cursor, timeoutSeconds: 15 });
    await sleep(250);
    const submitResponse = await post(bundle.reviewId, "submit", { revision: 1 });
    expect(submitResponse.status).toBe(200);

    const first = await waiting;
    const events: Body[] = [...first.events];
    if (!events.some((event) => event.kind === "export_ready")) {
      const follow = await ok("wait_for_decisions", { reviewId: bundle.reviewId, cursor: first.cursor, timeoutSeconds: 15 });
      events.push(...follow.events);
    }

    const expectedPaths = {
      html: join(home, "exports", `${bundle.reviewId}-r1.html`),
      json: join(home, "exports", `${bundle.reviewId}-r1.json`),
    };
    expect(events.map((event) => event.kind)).toEqual(["submitted", "export_ready"]);
    expect(events[1]).toMatchObject({
      kind: "export_ready",
      reviewId: bundle.reviewId,
      revision: 1,
      scope: { kind: "review" },
      paths: expectedPaths,
    });
    await expect(access(expectedPaths.html)).resolves.toBeUndefined();
    await expect(access(expectedPaths.json)).resolves.toBeUndefined();
  });

  it("does not write an export or emit export_ready on Submit for a review without reports", async () => {
    const request = decisionsOnlyFixture();
    await ok("publish_review", { request });
    expect((await post(request.reviewId, "accept-rest", { revision: 1 })).status).toBe(200);
    const { cursor } = await ok("wait_for_decisions", { reviewId: request.reviewId });

    expect((await post(request.reviewId, "submit", { revision: 1 })).status).toBe(200);
    const woken = await ok("wait_for_decisions", { reviewId: request.reviewId, cursor, timeoutSeconds: 10 });
    expect(woken.events.map((event: Body) => event.kind)).toEqual(["submitted"]);

    const after = await ok("wait_for_decisions", { reviewId: request.reviewId, cursor: woken.cursor, timeoutSeconds: 1 });
    expect(after).toMatchObject({ outcome: "timeout", events: [] });
    await expect(readdir(join(home, "exports"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stores backup_status steps in order, returns the latest in get_decisions, and does not wake wait_for_decisions", async () => {
    await ok("publish_review", { request: bundle });
    expect((await ok("get_decisions", { reviewId: bundle.reviewId })).backup).toBeNull();

    const { cursor } = await ok("wait_for_decisions", { reviewId: bundle.reviewId });
    const waiting = ok("wait_for_decisions", { reviewId: bundle.reviewId, cursor, timeoutSeconds: 2 });
    await sleep(200);

    const rowUrl = "https://example.invalid/artifacts/monday-2026-12-14";
    const s1 = await ok("backup_status", { reviewId: bundle.reviewId, revision: 1, step: "uploading", note: "Uploading 2 files" });
    expect(s1).toMatchObject({ reviewId: bundle.reviewId, revision: 1, step: "uploading", note: "Uploading 2 files" });
    expect((await ok("get_decisions", { reviewId: bundle.reviewId })).backup).toMatchObject({
      revision: 1, step: "uploading", note: "Uploading 2 files",
    });

    const s2 = await ok("backup_status", { reviewId: bundle.reviewId, revision: 1, step: "uploaded", url: rowUrl });
    expect(s2).toMatchObject({ reviewId: bundle.reviewId, revision: 1, step: "uploaded", url: rowUrl });
    expect((await ok("get_decisions", { reviewId: bundle.reviewId })).backup).toMatchObject({
      revision: 1, step: "uploaded", url: rowUrl,
    });

    const s3 = await ok("backup_status", { reviewId: bundle.reviewId, revision: 1, step: "summary_written" });
    expect(s3).toMatchObject({ reviewId: bundle.reviewId, revision: 1, step: "summary_written", url: rowUrl });
    expect((await ok("get_decisions", { reviewId: bundle.reviewId })).backup).toMatchObject({
      revision: 1, step: "summary_written", url: rowUrl,
    });

    const s4 = await ok("backup_status", {
      reviewId: bundle.reviewId, revision: 1, step: "failed", note: "Destination database not found",
    });
    expect(s4).toMatchObject({
      reviewId: bundle.reviewId, revision: 1, step: "failed", note: "Destination database not found", url: rowUrl,
    });
    expect((await ok("get_decisions", { reviewId: bundle.reviewId })).backup).toMatchObject({
      revision: 1, step: "failed", note: "Destination database not found", url: rowUrl,
    });

    // None of the agent's own backup_status events woke wait_for_decisions.
    const waitResult = await waiting;
    expect(waitResult).toMatchObject({
      outcome: "timeout",
      events: [],
      cursor,
      backup: { revision: 1, step: "failed", note: "Destination database not found", url: rowUrl },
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
  });

  it("refuses unknown steps, unsafe URLs, unknown reviews and nonexistent revisions", async () => {
    await ok("publish_review", { request: bundle });

    // Unknown step refused by MCP tool schema validation.
    const badStep = await call("backup_status", { reviewId: bundle.reviewId, revision: 1, step: "done" });
    expect(badStep.isError).toBe(true);

    // Unknown step also refused directly by the daemon HTTP endpoint.
    const badHttpStep = await post(bundle.reviewId, "backup-status", { revision: 1, step: "done" });
    expect(badHttpStep.status).toBe(400);

    // Unsafe or malformed URLs refused.
    for (const url of ["javascript:alert(1)", "file:///tmp/x", "not-a-url"]) {
      expect(await errorOf("backup_status", { reviewId: bundle.reviewId, revision: 1, step: "uploaded", url }))
        .toMatchObject({ code: "invalid_request" });
    }

    // Missing review or revision refused.
    expect(await errorOf("backup_status", { reviewId: "missing-review", revision: 1, step: "uploading" }))
      .toMatchObject({ code: "review_not_found" });
    expect(await errorOf("backup_status", { reviewId: bundle.reviewId, revision: 9, step: "uploading" }))
      .toMatchObject({ code: "invalid_revision" });
  });
});
