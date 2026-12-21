import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startReviewDaemon } from "../serve/index.js";
import { createDiffpanelMcpServer } from "./server.js";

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

  it("lists its eight tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      ["backup_status", "get_decisions", "list_reviews", "mark_applied", "mark_working", "publish_review", "reply", "wait_for_decisions"]);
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

  it("advertises the request as an object", async () => {
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "publish_review")?.inputSchema.properties?.request).toMatchObject({ type: "object" });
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
  });
});
