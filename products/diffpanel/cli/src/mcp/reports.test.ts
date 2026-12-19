import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ReportReceipt, ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startReviewDaemon } from "../serve/index.js";
import { DaemonClient } from "./daemon-client.js";
import { createDiffpanelMcpServer } from "./server.js";
import { decodeCursor } from "./wait.js";

const reviewId = "daily-summary";
const itemId = "summary";
const line = "nightly-retry";
const lineText = "The nightly build needed a retry.";
const comment = "Compare the available retry policies.";
const collection = "/api/reviews";
const reviewPath = `${collection}/${reviewId}`;
const review: ReviewRequest = {
  schema: "diffpanel.review/1",
  reviewId,
  revision: 1,
  title: "Daily summary",
  ask: "Read the summary and decide when to rerun the job.",
  requestedBy: { agent: "Test operator" },
  createdAt: "2026-06-01T08:00:00Z",
  groups: [{ id: "jobs", title: "Jobs" }],
  items: [
    {
      type: "report", id: itemId, title: "Build summary", summary: "The latest job completed.",
      report: {
        source: "Test runner",
        blocks: [{ type: "list", id: "build-attention", style: "attention", items: [{ id: line, text: lineText }] }],
      },
    },
    {
      id: "rerun", group: "jobs", title: "Rerun the job", summary: "Pick a time for another run.",
      actions: [
        { id: "now", kind: "accept", label: "Rerun now", outcome: "Rerun today." },
        { id: "later", kind: "later", label: "Delay", outcome: "Rerun next week." },
      ],
      recommended: "now",
      recommendationReason: "The runner is idle today.",
      comment: { requiredFor: [] },
      basis: [],
    },
  ],
};

let home: string;
let daemon: Awaited<ReturnType<typeof startReviewDaemon>> | undefined;
let client: Client | undefined;
const unexpectedErrors: unknown[] = [];

async function startDaemon() {
  daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
}

async function connectMcp() {
  const { server } = createDiffpanelMcpServer({ home, onError: (error) => unexpectedErrors.push(error) });
  client = new Client({ name: "diffpanel-reports-test", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-report-api-"));
  await startDaemon();
  expect((await http(collection, review)).status).toBe(200);
});

afterEach(async () => {
  try {
    await client?.close();
  } finally {
    client = undefined;
    try {
      await daemon?.close();
    } finally {
      daemon = undefined;
      await rm(home, { recursive: true, force: true });
    }
  }
  expect(unexpectedErrors.splice(0)).toEqual([]);
});

function http(path: string, body?: unknown) {
  return fetch(`${daemon!.url}${path}`, {
    signal: AbortSignal.timeout(5_000),
    headers: { authorization: `Bearer ${daemon!.info.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
}

function action(route: string, fields = {}) {
  return http(`${reviewPath}/${route}`, { revision: 1, itemId, ...fields });
}

async function mutate(route: string, fields = {}): Promise<ReportReceipt> {
  const response = await action(route, fields);
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.reports[0];
}

async function mcp(name: string, args: Record<string, unknown> = {}) {
  const result = await client!.callTool({ name, arguments: { reviewId, ...args } }) as CallToolResult;
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent!;
}

function wait(cursor: unknown) {
  return mcp("wait_for_decisions", { cursor, timeoutSeconds: 1 });
}

it("persists each report receipt change and streams the corresponding event", async () => {
  const read = await mutate("read-report");
  expect(read).toEqual({ itemId, readAt: expect.any(String), decisionAsked: [] });

  const acknowledged = await mutate("acknowledge-report");
  expect(acknowledged).toEqual({ ...read, acknowledgedAt: expect.any(String) });

  const asked = await mutate("ask-decision", { line, comment });
  const ask = { line, text: lineText, comment, at: expect.any(String) };
  expect(asked).toEqual({ ...acknowledged, decisionAsked: [ask] });
  expect(await mutate("withdraw-decision-ask", { line })).toEqual(acknowledged);
  expect(await mutate("unacknowledge-report")).toEqual(read);

  const stored = await (await http(reviewPath)).json();
  expect(stored.decisions.reports).toEqual([read]);

  const eventStream = new DaemonClient({ home }).events(reviewPath, 0, AbortSignal.timeout(5_000));
  try {
    for (const event of [
      { kind: "report_read", itemId, at: read.readAt },
      { kind: "report_acknowledged", itemId, at: acknowledged.acknowledgedAt },
      { kind: "decision_asked", itemId, ...asked.decisionAsked[0] },
      { kind: "decision_ask_withdrawn", itemId, line },
      { kind: "report_unacknowledged", itemId, sequence: stored.cursor },
    ]) {
      expect(await eventStream.next()).toMatchObject({ value: event, done: false });
    }
  } finally {
    await eventStream.return(undefined);
  }
}, 10_000);

it("rejects unknown items and decision items on every report route", async () => {
  for (const route of ["read-report", "acknowledge-report", "unacknowledge-report", "ask-decision", "withdraw-decision-ask"]) {
    for (const invalid of ["missing", "rerun"]) {
      const response = await action(route, { itemId: invalid, line });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: "unknown_item" } });
    }
  }
  const response = await action("ask-decision", { line: "missing" });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "unknown_attention_line" } });
}, 10_000);

it("refuses acknowledgment and ask changes after submit and still records a first read", async () => {
  expect((await action("accept-rest")).status).toBe(200);
  expect((await action("submit")).status).toBe(200);
  for (const route of ["acknowledge-report", "unacknowledge-report", "ask-decision", "withdraw-decision-ask"]) {
    const response = await action(route, { line });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "review_submitted" } });
  }
  expect(await mutate("read-report")).toEqual({ itemId, readAt: expect.any(String), decisionAsked: [] });
}, 10_000);

it("returns receipts on initial and timed-out waits without waking for reads or acknowledgments", async () => {
  await connectMcp();
  const initial = await mcp("wait_for_decisions");
  expect(initial).toMatchObject({ outcome: "events", events: [], reports: [{ itemId, decisionAsked: [] }] });
  await mutate("read-report");
  const acknowledged = await mutate("acknowledge-report");
  expect(await mcp("get_decisions")).toMatchObject({ reports: [acknowledged], decisions: { reports: [acknowledged] } });
  const read = await mutate("unacknowledge-report");
  expect(await wait(initial.cursor)).toMatchObject({ outcome: "timeout", cursor: initial.cursor, events: [], reports: [read] });
}, 10_000);

it("resumes a saved cursor after restart and wakes for both an ask and its withdrawal", async () => {
  await connectMcp();
  const initial = await mcp("wait_for_decisions");
  const asked = await mutate("ask-decision", { line, comment });
  await client!.close();
  await daemon!.close();
  await startDaemon();
  await connectMcp();

  const first = await wait(initial.cursor);
  expect(first).toMatchObject({ outcome: "events", reports: [asked] });
  expect(first.events).toMatchObject([{ kind: "decision_asked", itemId, ...asked.decisionAsked[0] }]);
  expect(decodeCursor(reviewId, first.cursor as string)).toBeGreaterThan(decodeCursor(reviewId, initial.cursor as string));

  const waiting = wait(first.cursor);
  const withdrawn = await mutate("withdraw-decision-ask", { line });
  const second = await waiting;
  expect(second).toMatchObject({ outcome: "events", reports: [withdrawn] });
  expect(second.events).toMatchObject([{ kind: "decision_ask_withdrawn", itemId, line }]);
  expect(await wait(second.cursor)).toMatchObject({ outcome: "timeout", events: [], cursor: second.cursor, reports: [withdrawn] });
}, 10_000);
