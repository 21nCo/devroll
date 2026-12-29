import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { MAX_ASSET_BYTES } from "@diffpanel/storage";
import { ReadBuffer } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ReviewDecisionItem, ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAssetsAdd } from "../assets/assets-command.js";
import { TINY_PNGS } from "../testing/tiny-pngs.js";
import { startReviewDaemon } from "../serve/index.js";
import { createDiffpanelMcpServer } from "./server.js";
import { MCP_MAX_MESSAGE_BYTES } from "./tools.js";

const reviewId = "rollout-plan";

function fixture(revision = 1, summary = "Roll out in the {id} region."): ReviewRequest {
  return {
    schema: "diffpanel.review/1",
    reviewId,
    revision,
    title: "Regional rollout",
    ask: "Choose the rollout order.",
    requestedBy: { agent: "Test operator" },
    createdAt: "2026-06-01T08:00:00Z",
    groups: [{ id: "regions", title: "Regions" }],
    items: ["east", "west"].map((id) => ({
      id, group: "regions", title: id, summary: id === "east" ? summary.replace("{id}", id) : `Roll out in the ${id} region.`,
      actions: [
        { id: "now", kind: "accept", label: "Roll out", outcome: "Roll out today." },
        { id: "later", kind: "later", label: "Delay", outcome: "Roll out next week." },
      ],
      recommended: "now",
      recommendationReason: "The previous region is healthy.",
      comment: { requiredFor: ["later"] },
      basis: [],
    })),
  };
}

const devrollVerdict = {
  schema: "devroll.verdict/1",
  repository: "octo/widget",
  head: "ab".repeat(20),
  runId: "test-run",
  createdAt: "2026-06-01T08:00:00Z",
  kind: "single",
  coverage: "complete",
  verdict: "changes_requested",
  findings: [{ severity: "high", title: "Missing rollback", path: "src/start.ts", line: 42 }],
  omitted: 0,
};

function withGitBasis(request = fixture()): ReviewRequest {
  (request.items[0] as ReviewDecisionItem).basis = [{
    kind: "git", repo: "Octo/Widget", ref: "main", commit: devrollVerdict.head,
  }];
  return request;
}

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("Diffpanel MCP tools", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
  let client: Client;
  const unexpected: unknown[] = [];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-mcp-test-"));
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
    ({ client } = await connect({ home }));
  });

  afterEach(async () => {
    await client.close();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
    expect(unexpected.splice(0)).toEqual([]);
  });

  async function connect(options: Parameters<typeof createDiffpanelMcpServer>[0]) {
    const server = createDiffpanelMcpServer({ ...options, onError: (error) => unexpected.push(error) });
    const connected = new Client({ name: "diffpanel-mcp-test", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverSide), connected.connect(clientSide)]);
    return { mcp: server, client: connected };
  }

  async function call(name: string, args: Body = {}, using = client): Promise<CallToolResult> {
    return await using.callTool({ name, arguments: args }) as CallToolResult;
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

  /** The owner acting in the review page. */
  async function owner(action: string, body: Body, revision = 1): Promise<void> {
    const response = await fetch(`${daemon.url}/api/reviews/${reviewId}/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ revision, ...body }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
  }

  const publish = (revision = 1, summary?: string) => ok("publish_review", { request: fixture(revision, summary) });

  it("lists its nine tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      ["add_assets", "backup_status", "get_decisions", "list_reviews", "mark_applied", "mark_working", "publish_review", "reply", "wait_for_decisions"]);
  });

  it("publishes a review, lists it and reads its open decisions", async () => {
    const published = await publish();
    expect(published).toMatchObject({
      reviewId, revision: 1, url: `${daemon.url}/r/${reviewId}`, carriedOverItemIds: [], clearedItemIds: [],
    });
    expect(published.snapshot).toMatch(/^[a-f0-9]{64}$/);
    expect((await ok("list_reviews")).reviews).toMatchObject([{ reviewId, revision: 1, state: "open", url: published.url }]);
    expect(await ok("list_reviews", { state: "submitted" })).toEqual({ reviews: [] });
    const read = await ok("get_decisions", { reviewId });
    expect(read.decisions).toMatchObject({ reviewId, revision: 1, state: "open", decisions: [], open: ["east", "west"] });
  });

  it("lists archived reviews only on request and still reads their decisions", async () => {
    await publish();
    const archive = async (action: string) => {
      const response = await fetch(`${daemon.url}/api/reviews/${reviewId}/${action}`, {
        method: "POST", headers: { authorization: `Bearer ${daemon.info.token}` },
      });
      expect(response.status).toBe(204);
    };
    await archive("archive");
    expect(await ok("list_reviews")).toEqual({ reviews: [] });
    expect(await ok("list_reviews", { includeArchived: false })).toEqual({ reviews: [] });
    expect((await ok("list_reviews", { includeArchived: true })).reviews).toMatchObject([{ reviewId, archivedBy: "owner" }]);
    expect(await ok("list_reviews", { includeArchived: true, state: "submitted" })).toEqual({ reviews: [] });
    expect((await ok("list_reviews", { includeArchived: true, state: "open" })).reviews).toHaveLength(1);

    await owner("decide", { itemId: "east", actionId: "now" });
    const read = await ok("get_decisions", { reviewId });
    expect(read.decisions).toMatchObject({ reviewId, state: "open", decisions: [{ itemId: "east", actionId: "now" }] });
    expect(await ok("mark_working", { reviewId, itemId: "east" })).toMatchObject({ status: "working" });

    await archive("unarchive");
    expect((await ok("list_reviews")).reviews).toMatchObject([{ reviewId }]);
  });

  it("reports each validation error with its JSON path and rule", async () => {
    const request = fixture();
    (request.items[0] as { actions: unknown[] }).actions.length = 1;
    const error = await errorOf("publish_review", { request });
    expect(error.code).toBe("invalid_request");
    expect(error.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: "$.items[0].actions", rule: expect.any(String) })]));
    expect(await ok("list_reviews")).toEqual({ reviews: [] });
  });

  it("reports an invalid report item with its JSON path", async () => {
    const request = {
      ...fixture(),
      items: [...fixture().items, {
        id: "weekly", type: "report", title: "Weekly report", summary: "One link is broken.",
        report: { source: "Test routine", blocks: [{ type: "text", text: "See [the item](r:missing)." }] },
      }],
    };
    const error = await errorOf("publish_review", { request });
    expect(error.code).toBe("invalid_request");
    expect(error.issues).toContainEqual({ path: "$.items[2].report.blocks[0].text", rule: "Unknown link target r:missing" });
    expect(await ok("list_reviews")).toEqual({ reviews: [] });
  });

  it("refuses a revision that is not higher, even when resent unchanged", async () => {
    await publish(2);
    for (const revision of [2, 1]) {
      expect(await errorOf("publish_review", { request: fixture(revision) })).toMatchObject({ code: "revision_not_newer" });
    }
    expect(await publish(3)).toMatchObject({ revision: 3 });
  });

  it("carries decisions over to a higher revision and lists the cleared items", async () => {
    await publish();
    await owner("decide", { itemId: "east", actionId: "now" });
    await owner("decide", { itemId: "west", actionId: "now" });
    const next = await publish(2, "Roll out in the {id} region, after the freeze.");
    expect(next).toMatchObject({ revision: 2, carriedOverItemIds: ["west"], clearedItemIds: ["east"] });
  });

  it("stores an informational verdict with a stable ID and carries decisions over when the verdict changes", async () => {
    const request = withGitBasis();
    await ok("publish_review", { request, devrollVerdict });
    expect(request.items.map(({ id }) => id)).toEqual(["east", "west"]);
    expect(await ok("get_decisions", { reviewId })).toMatchObject({
      decisions: { open: ["east", "west"], decisions: [] },
      reports: [{ itemId: "devroll-review", decisionAsked: [] }],
    });
    await owner("decide", { itemId: "east", actionId: "now" });

    const next = withGitBasis(fixture(2));
    const ready = { ...devrollVerdict, verdict: "ready", runId: "test-rerun", findings: [] };
    expect(await ok("publish_review", { request: next, devrollVerdict: ready })).toMatchObject({
      revision: 2, carriedOverItemIds: ["east"], clearedItemIds: [],
    });
    const response = await fetch(`${daemon.url}/api/reviews/${reviewId}`, {
      headers: { authorization: `Bearer ${daemon.info.token}` },
    });
    expect(response.status).toBe(200);
    const stored = await response.json() as { request: ReviewRequest };
    expect(stored.request.items).toHaveLength(3);
    expect(stored.request.items[2]).toMatchObject({
      id: "devroll-review",
      type: "report",
      report: { run: { status: "success" }, glance: { value: "Ready", tone: "ok" } },
    });
    expect(stored.request.items[2]).not.toHaveProperty("actions");
    expect(stored.request.items[2]).not.toHaveProperty("report.parent");
    expect(await ok("get_decisions", { reviewId })).toMatchObject({
      decisions: { open: ["west"], decisions: [{ itemId: "east", actionId: "now" }] },
      reports: [{ itemId: "devroll-review" }],
    });
  });

  it("validates the original request before the verdict and refuses invalid projections before publication", async () => {
    const invalid = { ...withGitBasis(), items: [{ id: "broken" }] };
    const unsupported = { ...devrollVerdict, schema: "devroll.verdict/2" };
    const originalError = await errorOf("publish_review", { request: invalid, devrollVerdict: unsupported });
    expect(originalError).toMatchObject({ code: "invalid_request" });
    expect(originalError.issues).toContainEqual(expect.objectContaining({ path: "$.items[0].title" }));

    const projectionError = await errorOf("publish_review", { request: withGitBasis(), devrollVerdict: unsupported });
    expect(projectionError).toMatchObject({
      code: "invalid_request",
      issues: [expect.objectContaining({ path: "$.devrollVerdict.schema" })],
    });
    for (const mismatch of [{ repository: "octo/other" }, { head: "cd".repeat(20) }]) {
      expect(await errorOf("publish_review", { request: withGitBasis(), devrollVerdict: { ...devrollVerdict, ...mismatch } }))
        .toMatchObject({ code: "invalid_request" });
    }
    expect(await ok("list_reviews")).toEqual({ reviews: [] });
  });

  it("applies the duplicate ID, item and UTF-8 byte limits after adding the report", async () => {
    const duplicate = withGitBasis();
    duplicate.groups.push({ id: "devroll-review", title: "Existing ID" });
    expect(await errorOf("publish_review", { request: duplicate, devrollVerdict })).toMatchObject({
      code: "invalid_request",
      issues: [{ path: "$.items[2].id", rule: "Duplicate id in this review" }],
    });

    const many = withGitBasis();
    const first = many.items[0]!;
    many.items = Array.from({ length: 200 }, (_, index) => ({ ...first, id: `item-${index}` }));
    expect(await errorOf("publish_review", { request: many, devrollVerdict })).toMatchObject({
      code: "invalid_request",
      issues: [{ path: "$.items", rule: "Request exceeds 200 items" }],
    });

    const large = withGitBasis();
    const spareBytes = 2_000_000 - Buffer.byteLength(JSON.stringify(large));
    large.title += "é".repeat(Math.floor(spareBytes / 2));
    expect(await errorOf("publish_review", { request: large, devrollVerdict })).toMatchObject({
      code: "invalid_request",
      issues: [{ path: "$", rule: "Request exceeds 2 MB of UTF-8 JSON" }],
    });
    expect(await ok("list_reviews")).toEqual({ reviews: [] });
  });

  it("replaces or drops a stored verdict when republishing a bundle", async () => {
    const request = withGitBasis();
    request.items.push({
      id: "main-report",
      type: "report",
      title: "Rollout report",
      summary: "Rollout decisions and evidence.",
      report: { source: "Test operator", blocks: [] },
    });
    request.bundle = { title: "Rollout bundle", main: "main-report" };
    const readRequest = async () => {
      const response = await fetch(`${daemon.url}/api/reviews/${reviewId}`, {
        headers: { authorization: `Bearer ${daemon.info.token}` },
      });
      expect(response.status).toBe(200);
      return (await response.json() as { request: ReviewRequest }).request;
    };
    await ok("publish_review", { request, devrollVerdict });
    const first = await readRequest();
    expect(first.bundle).toEqual(request.bundle);
    expect(first.items).toEqual([
      ...request.items,
      expect.objectContaining({ id: "devroll-review", report: expect.objectContaining({ parent: "main-report" }) }),
    ]);

    const ready = { ...devrollVerdict, verdict: "ready", head: "cd".repeat(20) };
    (first.items[0] as ReviewDecisionItem).basis = [{ kind: "git", repo: ready.repository, ref: "main", commit: ready.head }];
    await ok("publish_review", { request: { ...first, revision: 2 }, devrollVerdict: ready });
    const second = await readRequest();
    expect(second.items).toHaveLength(4);
    expect(second.items.at(-1)).toMatchObject({ id: "devroll-review", report: { parent: "main-report", glance: { value: "Ready" } } });

    (second.items[0] as ReviewDecisionItem).basis = [{ kind: "git", repo: ready.repository, ref: "main", commit: "ef".repeat(20) }];
    await ok("publish_review", { request: { ...second, revision: 3 } });
    const third = await readRequest();
    expect(third.bundle).toEqual(request.bundle);
    expect(third.items).toEqual(second.items.filter(item => item.id !== "devroll-review"));

    const stale = { id: "devroll-review", type: "report", report: { source: "Devroll", parent: "old-main" } };
    await ok("publish_review", { request: { ...third, revision: 4, items: [...third.items, stale] } });
    expect((await readRequest()).items).toEqual(third.items);
  });

  it("keeps a supplied report with the reserved ID when its source is different", async () => {
    const request = withGitBasis();
    const report = { id: "devroll-review", type: "report", title: "Operator review", summary: "Rollout notes.",
      report: { source: "Test operator", blocks: [] } } as const;
    await ok("publish_review", { request: { ...request, items: [...request.items, report] } });
    expect(await ok("get_decisions", { reviewId })).toMatchObject({ reports: [{ itemId: "devroll-review" }] });
  });

  it("reports progress on a decided item and fails with decision_changed after the owner changes it", async () => {
    await publish();
    await owner("decide", { itemId: "east", actionId: "now" });
    expect(await errorOf("mark_working", { reviewId, itemId: "east" })).toMatchObject({ code: "decision_not_read" });
    expect((await ok("get_decisions", { reviewId })).decisions.decisions).toMatchObject([{ itemId: "east", actionId: "now" }]);
    expect(await ok("mark_working", { reviewId, itemId: "east", note: "Starting" })).toEqual({ reviewId, itemId: "east", status: "working" });
    expect(await ok("mark_applied", { reviewId, itemId: "east" })).toMatchObject({ status: "applied" });
    expect((await ok("get_decisions", { reviewId })).progress).toEqual([{ itemId: "east", status: "applied", note: null }]);

    await owner("change", { itemId: "east", actionId: "later", comment: "Wait for the freeze to end." });
    for (const name of ["mark_working", "mark_applied"]) {
      expect(await errorOf(name, { reviewId, itemId: "east" })).toMatchObject({ code: "decision_changed" });
    }
    await ok("get_decisions", { reviewId });
    expect(await ok("mark_working", { reviewId, itemId: "east" })).toMatchObject({ status: "working" });
  });

  it("fails with decision_changed when the owner changed the decision and changed it back", async () => {
    await publish();
    await owner("decide", { itemId: "east", actionId: "now" });
    await ok("get_decisions", { reviewId });
    await owner("change", { itemId: "east", actionId: "later", comment: "Wait." });
    await owner("change", { itemId: "east", actionId: "now" });
    expect(await errorOf("mark_working", { reviewId, itemId: "east" })).toMatchObject({ code: "decision_changed" });
  });

  it("fails with decision_changed when a new revision cleared the decision", async () => {
    await publish();
    await owner("decide", { itemId: "east", actionId: "now" });
    await ok("get_decisions", { reviewId });
    await publish(2, "Rewritten.");
    expect(await errorOf("mark_applied", { reviewId, itemId: "east" })).toMatchObject({ code: "decision_changed" });
  });

  it("tells an undecided item from a changed one, and clears the error on a re-read", async () => {
    await publish();
    await ok("get_decisions", { reviewId });
    expect(await errorOf("mark_working", { reviewId, itemId: "east" })).toMatchObject({ code: "not_decided" });
    await owner("decide", { itemId: "east", actionId: "now" });
    await ok("get_decisions", { reviewId });
    await owner("clear", { itemId: "east" });
    expect(await errorOf("mark_working", { reviewId, itemId: "east" })).toMatchObject({ code: "decision_changed" });
    await ok("get_decisions", { reviewId });
    expect(await errorOf("mark_working", { reviewId, itemId: "east" })).toMatchObject({ code: "not_decided" });
  });

  it("reports a validation path for a key that holds a colon, and a non-object request", async () => {
    const request = { ...fixture(), "note: x": 1 };
    expect((await errorOf("publish_review", { request })).issues).toContainEqual({ path: '$["note: x"]', rule: "Unknown field" });
    expect(await errorOf("publish_review", { request: null })).toMatchObject({ code: "invalid_request" });
  });

  it("refuses a review ID that is not well-formed text", async () => {
    expect(await errorOf("get_decisions", { reviewId: "a\ud800" })).toMatchObject({ code: "invalid_request" });
  });

  it("reports a removed item as unknown after a re-read", async () => {
    await publish();
    await owner("decide", { itemId: "east", actionId: "now" });
    await ok("get_decisions", { reviewId });
    const next = fixture(2);
    next.items.shift();
    await ok("publish_review", { request: next });
    expect(await errorOf("mark_applied", { reviewId, itemId: "east" })).toMatchObject({ code: "decision_changed" });
    await ok("get_decisions", { reviewId });
    expect(await errorOf("mark_applied", { reviewId, itemId: "east" })).toMatchObject({ code: "unknown_item" });
  });

  it("refuses a review ID too long for a URL", async () => {
    for (const long of ["a".repeat(9_000), "審".repeat(2_000)]) {
      expect(await errorOf("get_decisions", { reviewId: long })).toMatchObject({ code: "invalid_request" });
    }
  });

  it("advertises the request and optional verdict as objects", async () => {
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "publish_review")?.inputSchema).toMatchObject({
      properties: { request: { type: "object" }, devrollVerdict: { type: "object" } },
    });
  });

  it("replies in an item's thread", async () => {
    await publish();
    const { reply } = await ok("reply", { reviewId, itemId: "west", text: "Which region ships first?" });
    expect(reply).toMatchObject({ itemId: "west", text: "Which region ships first?" });
    expect((await ok("get_decisions", { reviewId })).replies).toMatchObject([{ itemId: "west", text: "Which region ships first?" }]);
  });

  it("answers an unknown review or item with its own code", async () => {
    expect(await errorOf("get_decisions", { reviewId: "missing" })).toMatchObject({ code: "review_not_found" });
    expect(await errorOf("reply", { reviewId: "missing", itemId: "east", text: "Hi" })).toMatchObject({ code: "review_not_found" });
    expect(await errorOf("mark_working", { reviewId: "missing", itemId: "east" })).toMatchObject({ code: "review_not_found" });
    await publish();
    expect(await errorOf("reply", { reviewId, itemId: "north", text: "Hi" })).toMatchObject({ code: "unknown_item" });
    expect(await errorOf("mark_applied", { reviewId, itemId: "north" })).toMatchObject({ code: "unknown_item" });
  });

  describe("add_assets and asset_missing publish check", () => {
    function requestWithShots(shots: Array<{ id: string; before: string | null; after: string | null }>, revision = 1): ReviewRequest {
      const req = fixture(revision);
      const first = req.items[0] as ReviewDecisionItem;
      return {
        ...req,
        items: [{
          ...first,
          evidence: [{
            type: "screenshots" as const,
            id: "ui-shots",
            title: "Panel before and after",
            for: { items: ["hunk-1"] },
            shots: shots.map(({ id, before, after }) => ({
              id, label: `Shot ${id}`, viewport: { width: 1280, height: 800 }, before, after,
            })),
          }],
        }, ...req.items.slice(1)],
      };
    }

    it("adds images by path and base64 in the same record shape as the CLI, and dedupes across both", async () => {
      const bytesA = TINY_PNGS[0]!;
      const bytesB = TINY_PNGS[1]!;
      const filePath = join(home, "before.png");
      await writeFile(filePath, bytesA);
      const resolvedPath = await realpath(filePath);

      const cliHome = await mkdtemp(join(tmpdir(), "diffpanel-cli-compare-"));
      try {
        const cliResult = JSON.parse((await runAssetsAdd([filePath], { json: true }, { home: cliHome })).stdout) as Body;
        const mcpByPath = await ok("add_assets", { files: [{ path: filePath }] });
        expect(mcpByPath).toEqual({
          added: [{
            path: resolvedPath,
            created: true,
            asset: {
              ...cliResult.added[0].asset,
              createdAt: expect.any(String),
            },
          }],
          failed: [],
        });

        // Re-adding the same bytes over base64 dedupes and returns the identical stored AssetRecord.
        const mcpByBase64 = await ok("add_assets", {
          files: [
            { name: "before-copy.png", base64: bytesA.toString("base64") },
            { name: "after.png", base64: `${bytesB.toString("base64").slice(0, 12)}\r\n${bytesB.toString("base64").slice(12)}` },
          ],
        });
        expect(mcpByBase64).toEqual({
          added: [
            { name: "before-copy.png", created: false, asset: mcpByPath.added[0].asset },
            {
              name: "after.png",
              created: true,
              asset: {
                ref: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
                type: "image/png",
                bytes: bytesB.length,
                width: 1,
                height: 1,
                createdAt: expect.any(String),
              },
            },
          ],
          failed: [],
        });
      } finally {
        await rm(cliHome, { recursive: true, force: true });
      }
    });

    it("accepts two separately wrapped entries that together decode to exactly the limit", async () => {
      const wrap = (bytes: Buffer) => `${bytes.toString("base64").match(/.{1,64}/g)!.join("\r\n")}\r\n`;
      const first = 4 * 1024 * 1024 + 33;
      const result = await ok("add_assets", { files: [
        { name: "part-1.bin", base64: wrap(Buffer.alloc(first)) },
        { name: "part-2.bin", base64: wrap(Buffer.alloc(MAX_ASSET_BYTES - first)) },
      ] });
      expect(result).toMatchObject({ added: [], failed: [{ name: "part-1.bin" }, { name: "part-2.bin" }] });
      expect(result.failed.map(({ error }: Body) => error.code)).not.toContain("too-large");
    });

    it("accepts many separately wrapped entries that together decode to exactly the limit", async () => {
      const wrap = (bytes: Buffer) => `${bytes.toString("base64").match(/.{1,64}/g)!.join("\r\n")}\r\n`;
      const small = Array.from({ length: 9 }, (_, index) => ({ name: `small-${index}.bin`, base64: wrap(Buffer.alloc(97)) }));
      const result = await ok("add_assets", { files: [...small, { name: "large.bin", base64: wrap(Buffer.alloc(MAX_ASSET_BYTES - 9 * 97)) }] });
      expect(result.failed).toHaveLength(10);
      expect(result.failed.map(({ error }: Body) => error.code)).not.toContain("too-large");
    });

    it("rejects an oversize base64 call (single image or combined) without storing anything", async () => {
      const oversizeSingle = Buffer.alloc(MAX_ASSET_BYTES + 1).toString("base64");
      const singleError = await errorOf("add_assets", { files: [{ name: "huge.png", base64: oversizeSingle }] });
      expect(singleError).toMatchObject({
        code: "too_large",
        limit: { name: "maxBytes", max: MAX_ASSET_BYTES, actual: MAX_ASSET_BYTES + 1 },
      });

      const sixMb = Buffer.alloc(6 * 1024 * 1024).toString("base64");
      const combinedError = await errorOf("add_assets", {
        files: [{ name: "part-1.png", base64: sixMb }, { name: "part-2.png", base64: sixMb }],
      });
      expect(combinedError).toMatchObject({
        code: "too_large",
        limit: { name: "maxBytes", max: MAX_ASSET_BYTES, actual: 12 * 1024 * 1024 },
      });
    });

    it("checks a large base64 payload under the limit as an image, not as an internal error", async () => {
      const nineMb = Buffer.alloc(9 * 1024 * 1024).toString("base64");
      const result = await ok("add_assets", { files: [{ name: "blank.bin", base64: nineMb }] });
      expect(result).toMatchObject({ added: [], failed: [{ name: "blank.bin", error: { code: "unsupported-type" } }] });
    });

    it("accepts a stdio message carrying the full base64 allowance", () => {
      const buffer = new ReadBuffer({ maxBufferSize: MCP_MAX_MESSAGE_BYTES });
      const base64 = "A".repeat(Math.ceil(MAX_ASSET_BYTES / 3) * 4);
      const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_assets", arguments: { files: [{ name: "full.png", base64 }] } } };
      buffer.append(Buffer.from(`${JSON.stringify(message)}\n`));
      expect(buffer.readMessage()).toMatchObject({ method: "tools/call" });
    });

    it("stores the good files of a call and names each refused one with the CLI's error", async () => {
      const good = join(home, "good.png");
      await writeFile(good, TINY_PNGS[2]!);
      const absent = join(home, "absent.png");
      const cliHome = await mkdtemp(join(tmpdir(), "diffpanel-cli-compare-"));
      try {
        const cli = JSON.parse((await runAssetsAdd([absent], { json: true }, { home: cliHome })).stdout) as Body;
        const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64");
        const result = await ok("add_assets", { files: [
          { path: good },
          { path: absent },
          { name: "bad.png", base64: "not-valid!base64" },
          { name: "logo.svg", base64: svg },
        ] });
        expect(result.added).toEqual([{ path: await realpath(good), created: true, asset: expect.objectContaining({ type: "image/png" }) }]);
        expect(result.failed).toEqual([
          { path: absent, error: cli.failed[0].error },
          { name: "bad.png", error: { code: "invalid-base64", message: expect.any(String) } },
          { name: "logo.svg", error: expect.objectContaining({ code: "svg" }) },
        ]);
      } finally {
        await rm(cliHome, { recursive: true, force: true });
      }
    });

    it("refuses a relative path", async () => {
      expect(await errorOf("add_assets", { files: [{ path: "shots/before.png" }] })).toMatchObject({ code: "invalid_request" });
    });

    it("refuses publish_review with asset_missing and missing JSON paths, then succeeds once added", async () => {
      const missingA = `sha256:${"1".repeat(64)}`;
      const missingB = `sha256:${"2".repeat(64)}`;

      const single = await errorOf("publish_review", {
        request: withGitBasis(requestWithShots([{ id: "one", before: missingA, after: null }])),
        devrollVerdict,
      });
      expect(single).toMatchObject({
        code: "asset_missing",
        paths: ["$.items[0].evidence[0].shots[0].before"],
      });

      const both = await errorOf("publish_review", {
        request: requestWithShots([{ id: "pair", before: missingA, after: missingB }]),
      });
      expect(both).toMatchObject({
        code: "asset_missing",
        paths: [
          "$.items[0].evidence[0].shots[0].before",
          "$.items[0].evidence[0].shots[0].after",
        ],
      });

      const added = await ok("add_assets", {
        files: [
          { name: "before.png", base64: TINY_PNGS[0]!.toString("base64") },
          { name: "after.png", base64: TINY_PNGS[1]!.toString("base64") },
        ],
      });
      const published = await ok("publish_review", {
        request: requestWithShots([{
          id: "pair",
          before: added.added[0].asset.ref,
          after: added.added[1].asset.ref,
        }]),
      });
      expect(published).toMatchObject({ reviewId, revision: 1 });
    });
  });

  describe("without a running daemon", () => {
    let child: number | undefined;

    afterEach(() => {
      if (child) process.kill(child);
      child = undefined;
    });

    // A stand-in for `diffpanel serve`: publishes daemon.json, then answers every request with an empty list.
    async function fakeDaemon(delayMs: number, openingStore = false) {
      const script = join(home, "fake-daemon.mjs");
      await writeFile(script, `
        import { createServer } from "node:http";
        import { writeFile } from "node:fs/promises";
        import { join } from "node:path";
        const home = process.env.DIFFPANEL_HOME;
        const opened = Date.now() + 600;
        const server = createServer((request, response) => {
          const ok = request.headers.authorization === "Bearer " + "0".repeat(64);
          const starting = ${openingStore} && Date.now() < opened;
          const status = !ok ? 401 : starting ? 503 : 200;
          response.writeHead(status, { "content-type": "application/json" })
            .end(starting ? JSON.stringify({ error: { code: "starting", message: "Diffpanel is starting" } }) : ok ? "[]" : "{}");
        });
        await writeFile(join(home, "started.pid"), String(process.pid));
        await new Promise((resolve) => setTimeout(resolve, ${delayMs}));
        server.listen(0, "127.0.0.1", async () => {
          const { port } = server.address();
          await writeFile(join(home, "daemon.json"), JSON.stringify({ host: "127.0.0.1", port, token: "0".repeat(64) }));
        });
        setTimeout(() => process.exit(0), 30_000);
      `);
      return { command: process.execPath, args: [script] };
    }

    it("starts the daemon and waits for its daemon file", async () => {
      await daemon.close();
      await rm(join(home, "daemon.json"), { force: true });
      const connected = await connect({ home, daemonCommand: await fakeDaemon(300) });
      try {
        expect(await call("list_reviews", {}, connected.client)).toMatchObject({ structuredContent: { reviews: [] } });
        child = Number(await readFile(join(home, "started.pid"), "utf8"));
        expect(child).toBeGreaterThan(0);
      } finally {
        await connected.client.close();
      }
    });

    it("replaces a daemon file whose daemon is gone", async () => {
      await daemon.close();
      // The port a stopped daemon listened on.
      const gone = daemon.info.port;
      await writeFile(join(home, "daemon.json"), JSON.stringify({ host: "127.0.0.1", port: gone, token: "1".repeat(64) }));
      const connected = await connect({ home, daemonCommand: await fakeDaemon(0) });
      try {
        const result = await call("list_reviews", {}, connected.client);
        expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
        child = Number(await readFile(join(home, "started.pid"), "utf8"));
      } finally {
        await connected.client.close();
      }
    });

    it("waits through a daemon that is still opening its store, and ignores a stranger on a stale port", async () => {
      await daemon.close();
      const stranger = createServer((_request, response) => response.writeHead(200).end("<html></html>"));
      await new Promise<void>((resolve) => stranger.listen(0, "127.0.0.1", resolve));
      const { port } = stranger.address() as AddressInfo;
      await writeFile(join(home, "daemon.json"), JSON.stringify({ host: "127.0.0.1", port, token: "1".repeat(64) }));
      const connected = await connect({ home, daemonCommand: await fakeDaemon(0, true) });
      try {
        const result = await call("list_reviews", {}, connected.client);
        expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
        child = Number(await readFile(join(home, "started.pid"), "utf8"));
      } finally {
        await connected.client.close();
        await new Promise((resolve) => stranger.close(resolve));
      }
    });

    it("reports daemon_unavailable when the daemon never appears", async () => {
      await daemon.close();
      await rm(join(home, "daemon.json"), { force: true });
      const connected = await connect({
        home, startTimeoutMs: 300, daemonCommand: { command: process.execPath, args: ["-e", "0"] },
      });
      try {
        const result = await call("list_reviews", {}, connected.client);
        expect(result.isError).toBe(true);
        expect((result.structuredContent as Body).error.code).toBe("daemon_unavailable");
        await sleep(0);
      } finally {
        await connected.client.close();
      }
    });

    it.skipIf(process.platform === "win32")("returns the account error when the daemon would open another account's home", async () => {
      await daemon.close();
      await rm(join(home, "daemon.json"), { force: true });
      const connected = await connect({
        home, startTimeoutMs: 100, daemonCommand: { command: process.execPath, args: ["-e", "0"] },
      });
      const uid = vi.spyOn(process as Required<NodeJS.Process>, "geteuid").mockReturnValue((await stat(home)).uid + 1);
      try {
        const result = await call("list_reviews", {}, connected.client);
        expect(result.isError).toBe(true);
        expect((result.structuredContent as Body).error).toMatchObject({
          code: "daemon_unavailable",
          message: `${home} belongs to another account. Set DIFFPANEL_HOME to a folder you own.`,
        });
      } finally {
        uid.mockRestore();
        await connected.client.close();
      }
    });
  });
});
