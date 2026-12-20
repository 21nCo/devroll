import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { hashReviewSnapshot, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDiffpanelMcpServer } from "../mcp/server.js";
import { startReviewDaemon } from "../serve/index.js";

const skill = readFileSync(new URL("../../../skills/diffpanel-review/SKILL.md", import.meta.url), "utf8");
const reviewId = "lost-publish-plan";

function intended(revision = 1, summary = "Move the job to the new queue."): ReviewRequest {
  return {
    schema: "diffpanel.review/1",
    reviewId,
    revision,
    title: "Queue migration",
    ask: "Choose how to migrate.",
    requestedBy: { agent: "Test operator" },
    createdAt: "2026-06-01T08:00:00Z",
    groups: [{ id: "jobs", title: "Jobs" }],
    items: [{
      id: "nightly", group: "jobs", title: "Nightly job", summary,
      actions: [
        { id: "move", kind: "accept", label: "Move", outcome: "Move the job today." },
        { id: "later", kind: "later", label: "Delay", outcome: "Move the job next week." },
      ],
      recommended: "move",
      recommendationReason: "The new queue is healthy.",
      comment: { requiredFor: [] },
      basis: [],
    }],
  };
}

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("recovering a publish whose response was lost", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
  let client: Client;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-lost-publish-test-"));
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
    const server = createDiffpanelMcpServer({ home, onError: (error) => { throw error; } });
    client = new Client({ name: "diffpanel-lost-publish-test", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverSide), client.connect(clientSide)]);
  });

  afterEach(async () => {
    await client.close();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });

  async function ok(name: string, args: Body = {}): Promise<Body> {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult;
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as Body;
  }

  /** The daemon stores the publish and the agent never sees the answer. */
  async function storeWithLostResponse(request: ReviewRequest): Promise<void> {
    const response = await fetch(`${daemon.url}/api/reviews`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(response.status, await response.clone().text()).toBe(200);
  }

  async function ownerRequestsRefresh(revision: number): Promise<void> {
    const response = await fetch(`${daemon.url}/api/reviews/${reviewId}/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ revision, itemId: null }),
    });
    expect(response.status, await response.clone().text()).toBe(204);
  }

  it("finds the stored revision and its page without the request or URL in get_decisions", async () => {
    await storeWithLostResponse(intended());
    const read = await ok("get_decisions", { reviewId });
    expect(read.decisions).toMatchObject({ reviewId, revision: 1, state: "open" });
    expect(JSON.stringify(read)).not.toContain(daemon.url);
    expect(read).not.toHaveProperty("request");
    const row = (await ok("list_reviews")).reviews.find((review: Body) => review.reviewId === reviewId);
    expect(row).toMatchObject({ revision: 1, state: "open", url: `${daemon.url}/r/${reviewId}` });
  });

  it("matches the stored snapshot to the intended request and refuses a different one", async () => {
    await storeWithLostResponse(intended());
    const { decisions } = await ok("get_decisions", { reviewId });
    expect(decisions.snapshot).toBe(await hashReviewSnapshot(intended()));
    expect(decisions.snapshot).not.toBe(await hashReviewSnapshot(intended(1, "Move the job to a third queue.")));
  });

  it("treats a missing review, or a lower stored revision, as not stored so the same request can be retried", async () => {
    expect((await client.callTool({ name: "get_decisions", arguments: { reviewId } }) as CallToolResult).isError).toBe(true);
    const first = await ok("publish_review", { request: intended() });
    expect((await ok("get_decisions", { reviewId })).decisions.revision).toBeLessThan(2);
    const retried = await ok("publish_review", { request: intended(2) });
    expect(retried).toMatchObject({ revision: 2 });
    expect(retried.snapshot).not.toBe(first.snapshot);
  });

  it("delivers a refresh requested before confirmation from the cursor kept before the link was shared", async () => {
    await storeWithLostResponse(intended());
    const kept = await ok("wait_for_decisions", { reviewId });
    await ownerRequestsRefresh(1);
    const afterConfirmation = await ok("wait_for_decisions", { reviewId, cursor: kept.cursor, timeoutSeconds: 5 });
    expect(afterConfirmation.outcome).toBe("events");
    expect(afterConfirmation.events).toMatchObject([{ kind: "refresh_requested", itemId: null }]);
  });

  it("tells agents the recovery steps the transcript above follows", () => {
    expect(skill).toMatch(/## Recover a lost publish response/);
    expect(skill).toMatch(/`get_decisions` returns neither the URL nor the request/);
    expect(skill).toMatch(/`list_reviews` and take the row whose `reviewId` and `revision` match/);
    expect(skill).toMatch(/Share the link as unconfirmed, only through a channel the owner authorized/);
    expect(skill).toMatch(/names that revision and snapshot and a fresh `get_decisions` still returns both/);
    expect(skill).toMatch(/hold every decision and refresh/);
    expect(skill).toMatch(/for a later revision keep the cursor you already hold/);
    expect(skill).toMatch(/including `refresh_requested` events that arrived on hold/);
  });
});
