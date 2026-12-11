import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewEvent, StoredDecisionReview } from "@diffpanel/storage/reviews";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startReviewDaemon, stopReviewDaemon } from "./index.js";

const reviewId = "rollout/phase #2";
const reviewerPath = `/r/${encodeURIComponent(reviewId)}`;
const collection = "/api/reviews";
const review = `${collection}${reviewerPath.slice(2)}`;
const events = `${review}/events`;

function fixture(revision = 1): ReviewRequest {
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
      id, group: "regions", title: id, summary: `Roll out in the ${id} region.`,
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

describe("Diffpanel review HTTP contract", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-serve-test-"));
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
  });

  afterEach(async () => {
    try {
      await daemon?.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  function call(path: string, init: RequestInit = {}, native = true): Promise<Response> {
    const headers = new Headers(init.headers);
    if (native) headers.set("authorization", `Bearer ${daemon.info.token}`);
    return fetch(`${daemon.url}${path}`, { signal: AbortSignal.timeout(8_000), ...init, headers });
  }

  function post(path: string, body: unknown): Promise<Response> {
    return call(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
  }

  function mutate(action: string, fields = {}): Promise<Response> {
    return post(`${review}/${action}`, { revision: 1, ...fields });
  }

  async function seed(revision = 1): Promise<void> {
    const response = await post(collection, fixture(revision));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      reviewId, revision, url: `${daemon.url}${reviewerPath}`, snapshot: expect.any(String),
    });
  }

  async function getReview(): Promise<StoredDecisionReview> {
    const response = await call(review);
    expect(response.status).toBe(200);
    return response.json() as Promise<StoredDecisionReview>;
  }

  async function subscribe(path = events, headers?: HeadersInit) {
    const response = await call(path, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    return {
      async next(): Promise<ReviewEvent> {
        for (;;) {
          const end = pending.indexOf("\n\n");
          if (end !== -1) {
            const frame = pending.slice(0, end);
            pending = pending.slice(end + 2);
            if (frame.startsWith(":")) continue;
            const [id, data] = frame.split("\n");
            const event = JSON.parse(data!.slice("data: ".length)) as ReviewEvent;
            expect(id).toBe(`id: ${event.sequence}`);
            return event;
          }
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Review event stream ended");
          pending += chunk.value;
        }
      },
      close: () => reader.cancel(),
      read: () => reader.read(),
    };
  }

  it("persists decisions and streams the review lifecycle in order, including on resume", async () => {
    await seed();
    const stream = await subscribe();
    expect((await mutate("decide", { itemId: "east", actionId: "now" })).status).toBe(200);
    const firstEvent = await stream.next();
    expect(firstEvent).toMatchObject({ kind: "decided", itemId: "east", reviewId, revision: 1 });

    expect((await mutate("change", { itemId: "east", actionId: "later", comment: "Wait for the load test." })).status).toBe(200);
    expect((await mutate("accept-rest")).status).toBe(200);
    expect((await mutate("submit")).status).toBe(200);
    expect(await (await call(`${collection}?state=submitted`)).json()).toMatchObject([{ reviewId, state: "submitted" }]);
    expect((await mutate("clear", { itemId: "east" })).status).toBe(409);
    expect((await mutate("reopen")).status).toBe(200);

    const stored = await getReview();
    expect(stored.request).toEqual(fixture());
    expect(stored.decisions).toMatchObject({
      state: "open",
      submittedAt: null,
      open: [],
      decisions: [
        { itemId: "east", actionId: "later", comment: "Wait for the load test.", via: "item" },
        { itemId: "west", actionId: "now", via: "accept-rest" },
      ],
    });

    const remaining: ReviewEvent[] = [];
    for (let index = 0; index < 4; index++) remaining.push(await stream.next());
    expect(remaining.map(({ kind, itemId }) => [kind, itemId])).toEqual([
      ["changed", "east"], ["decided", "west"], ["submitted", null], ["reopened", null],
    ]);
    expect(remaining.at(-1)?.sequence).toBe(stored.cursor);
    await stream.close();

    const resumed = await subscribe(`${events}?cursor=0`, { "last-event-id": String(firstEvent.sequence) });
    for (const event of remaining) expect(await resumed.next()).toEqual(event);
    await resumed.close();
  }, 12_000);

  it("tracks refreshes, progress and replies while rejecting stale and malformed writes", async () => {
    await seed();
    expect((await mutate("decide", { itemId: "east", actionId: "later" })).status).toBe(400);
    expect((await mutate("decide", { itemId: 17, actionId: "now" })).status).toBe(400);
    expect((await call(review, { method: "DELETE" })).status).toBe(405);
    expect((await call(`${events}?cursor=NaN`)).status).toBe(400);

    const itemId = "east";
    expect((await mutate("decide", { itemId, actionId: "now" })).status).toBe(200);
    const decisionCursor = (await getReview()).cursor;
    expect((await mutate("progress", { itemId, decisionCursor, status: "working", note: "Deploying." })).status).toBe(204);
    expect(await (await call(`${review}/progress`)).json()).toEqual([{ itemId, status: "working", note: "Deploying." }]);
    expect((await mutate("clear", { itemId })).status).toBe(200);
    const stale = await mutate("progress", { itemId, decisionCursor, status: "applied" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "stale_decision" } });
    expect(await (await call(`${review}/progress`)).json()).toEqual([]);

    expect((await mutate("refresh", { itemId })).status).toBe(204);
    const reply = await mutate("replies", { itemId, text: "The load test passed." });
    expect(reply.status).toBe(201);
    expect(await (await call(`${review}/replies`)).json()).toEqual([await reply.json()]);
    const stream = await subscribe(`${events}?cursor=${decisionCursor}`);
    for (const kind of ["progress", "cleared", "refresh_requested", "reply"]) expect((await stream.next()).kind).toBe(kind);
    await stream.close();

    await seed(2);
    expect((await mutate("refresh")).status).toBe(409);
    expect(await (await call(`${review}?revision=1`)).json()).toMatchObject({ request: { revision: 1 } });
  }, 12_000);

  it("refuses unauthenticated native requests and foreign browser and Host requests", async () => {
    expect((await call(collection, {}, false)).status).toBe(401);
    expect((await call(collection, { headers: { origin: "https://test-foreign.example" } })).status).toBe(403);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${daemon.url}${collection}`, {
        headers: { host: "test-foreign.example", authorization: `Bearer ${daemon.info.token}` },
        signal: AbortSignal.timeout(3_000),
      }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.once("error", reject);
      request.end();
    });
    expect(status).toBe(403);
    expect((await call(collection, {
      headers: { "sec-fetch-site": "cross-site", origin: "https://test-foreign.example" },
    }, false)).status).toBe(401);
  });

  it("opens a posted page and serves packaged assets and the API to its own origin", async () => {
    // Use node:http for navigation because fetch owns the Sec-Fetch-Mode header.
    const shell = await new Promise<string>((resolve, reject) => {
      const request = httpRequest(`${daemon.url}${reviewerPath}`, {
        headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
        signal: AbortSignal.timeout(3_000),
      }, (response) => {
        response.setEncoding("utf8");
        let body = "";
        response.on("data", (chunk: string) => { body += chunk; });
        response.once("end", () => resolve(body));
        response.once("error", reject);
      });
      request.once("error", reject);
      request.end();
    });
    expect(shell).toContain("<title>Diffpanel</title>");
    expect(shell).not.toContain(daemon.info.token);

    const build = join(home, "web");
    await mkdir(join(build, "assets"), { recursive: true });
    await writeFile(join(build, "index.html"), '<script type="module" src="/assets/review.js"></script>');
    await writeFile(join(build, "assets", "review.js"), "export {};");
    const pageHeaders = { "sec-fetch-site": "same-origin" };
    expect(await (await call(reviewerPath, { headers: pageHeaders }, false)).text()).toContain("/assets/review.js");
    expect(await (await call("/assets/review.js", { headers: pageHeaders }, false)).text()).toBe("export {};");
    const privateFile = join(home, "private.js");
    await writeFile(privateFile, "// Outside the web directory");
    await symlink(privateFile, join(build, "assets", "outside.js"));
    expect((await call("/assets/outside.js")).status).toBe(404);
    expect(await (await call(collection, { headers: pageHeaders }, false)).json()).toEqual([]);
    const published = await call(collection, {
      method: "POST", headers: { ...pageHeaders, origin: daemon.url, "content-type": "application/json" },
      body: JSON.stringify(fixture()),
    }, false);
    expect(published.status).toBe(200);
    const stop = await call("/shutdown", { method: "POST", headers: { ...pageHeaders, origin: daemon.url } }, false);
    expect(stop.status).toBe(401);
  });

  it("names the occupied port and stops the discovered daemon with an open event stream", async () => {
    const collisionHome = join(home, "second");
    await expect(startReviewDaemon({ home: collisionHome, port: daemon.info.port }))
      .rejects.toThrow(`port ${daemon.info.port} is already in use`);
    await expect(access(join(collisionHome, "daemon.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const discovery = join(home, "daemon.json");
    expect(JSON.parse(await readFile(discovery, "utf8"))).toMatchObject({
      host: "127.0.0.1", port: daemon.info.port, token: daemon.info.token,
    });

    await seed();
    const stream = await subscribe();
    expect(await stopReviewDaemon(home)).toBe(true);
    expect((await stream.read()).done).toBe(true);
    await daemon.closed;
    await expect(access(discovery)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await stopReviewDaemon(home)).toBe(false);
  }, 12_000);
});
