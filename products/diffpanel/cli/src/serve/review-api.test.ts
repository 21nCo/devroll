import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { request as httpRequest, type OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ReviewStore, type ReviewEvent, type StoredDecisionReview } from "@diffpanel/storage/reviews";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serve, startReviewDaemon, stopReviewDaemon } from "./index.js";

const reviewId = "rollout/phase #2";
const reviewerPath = `/r/${encodeURIComponent(reviewId)}`;
const collection = "/api/reviews";
const review = `${collection}${reviewerPath.slice(2)}`;
const events = `${review}/events`;

async function expectLifetimeLockReleased(home: string) {
  await expect(access(join(home, "daemon.lock"))).rejects.toMatchObject({ code: "ENOENT" });
}

function fixture(revision = 1, id = reviewId): ReviewRequest {
  return {
    schema: "diffpanel.review/1",
    reviewId: id,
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

  // Node's fetch owns Sec-Fetch-Mode and normalizes Host.
  function raw(path: string, headers: OutgoingHttpHeaders, url = daemon.url): Promise<{ status: number | undefined; body: string }> {
    return new Promise((resolve, reject) => {
      const request = httpRequest(`${url}${path}`, { headers, signal: AbortSignal.timeout(3_000) }, (response) => {
        response.setEncoding("utf8");
        let body = "";
        response.on("data", (chunk: string) => { body += chunk; });
        response.once("end", () => resolve({ status: response.statusCode, body }));
        response.once("error", reject);
      });
      request.once("error", reject);
      request.end();
    });
  }

  function post(path: string, body: unknown): Promise<Response> {
    return call(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
  }

  function mutate(action: string, fields = {}): Promise<Response> {
    return post(`${review}/${action}`, { revision: 1, ...fields });
  }

  async function seed(revision = 1, id = reviewId, page = reviewerPath, api = review) {
    const response = await post(collection, fixture(revision, id));
    expect(response.status).toBe(200);
    const receipt = await response.json() as { url: string; apiUrl: string };
    expect(receipt).toMatchObject({
      reviewId: id, revision, url: `${daemon.url}${page}`, apiUrl: `${daemon.url}${api}`, snapshot: expect.any(String),
    });
    return receipt;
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
    const wrongMethod = await call(`${review}/progress`, { method: "DELETE" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET, POST");
    expect((await call(`${review}/missing`)).status).toBe(404);
    expect((await call(`${review}/`)).status).toBe(404);
    expect((await call(`${collection}/%ZZ`)).status).toBe(400);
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

  it("round-trips dot, tilde and literal marker IDs without addressing a neighboring review", async () => {
    const cases = [
      ["~x", "~~x", "~x"],
      ["~~x", "~~~x", "~~x"],
      [".", "~.", ":."],
      ["..", "~..", ":.."],
      [":..", "%3A..", "%3A.."],
    ] as const;
    const published = [];
    for (const [id, page, api] of cases) {
      const receipt = await seed(1, id, `/r/${page}`, `${collection}/${api}`);
      published.push({ id, ...receipt });
    }
    for (const { id, url, apiUrl } of published) {
      expect((await call(new URL(url).pathname)).status).toBe(200);
      const path = new URL(apiUrl).pathname;
      expect(await (await call(path)).json()).toMatchObject({ request: { reviewId: id } });
      expect((await post(`${path}/decide`, { revision: 1, itemId: "east", actionId: "now" })).status).toBe(200);
      const stream = await subscribe(`${path}/events`);
      try {
        expect(await stream.next()).toMatchObject({ reviewId: id, kind: "decided", itemId: "east" });
      } finally {
        await stream.close();
      }
    }
  }, 12_000);

  it("rejects an oversized encoded review ID before it creates a review", async () => {
    const id = "雪".repeat(910) + "ab";
    const response = await post(collection, fixture(1, id + "c"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: "Encoded review ID exceeds the URL length limit" } });
    expect(await (await call(collection)).json()).toEqual([]);
    const segment = encodeURIComponent(id);
    const receipt = await seed(1, id, `/r/${segment}`, `${collection}/${segment}`);
    expect((await call(new URL(receipt.apiUrl).pathname)).status).toBe(200);
  });

  it("refuses unauthenticated native requests and foreign browser and Host requests", async () => {
    expect((await call(collection, {}, false)).status).toBe(401);
    const origin = "https://test-foreign.example";
    expect((await call(collection, { headers: { origin } })).status).toBe(403);
    for (const site of ["cross-site", "same-site"]) {
      expect((await raw(collection, { "sec-fetch-site": site })).status).toBe(401);
    }
    expect((await raw(collection, {
      host: "test-foreign.example", authorization: `Bearer ${daemon.info.token}`,
    })).status).toBe(403);
    expect((await raw(collection, { host: "test-foreign.example", "sec-fetch-site": "same-origin" })).status).toBe(403);
    expect((await call(collection, {
      method: "POST",
      headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify(fixture()),
    }, false)).status).toBe(401);
    expect(await (await call(collection)).json()).toEqual([]);
  });

  it("opens a posted page and serves packaged assets and the API to its own origin", async () => {
    const shell = await raw(reviewerPath, {
      "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document",
    });
    expect(shell.status).toBe(200);
    expect(shell.body).toContain("<title>Diffpanel</title>");
    expect(shell.body).not.toContain(daemon.info.token);

    const build = join(home, "web");
    const asset = "/assets/nested/review.js";
    await mkdir(join(build, "assets", "nested"), { recursive: true });
    await writeFile(join(build, "index.html"), `<script type="module" src="${asset}"></script>`);
    await writeFile(join(build, asset), "export {};");
    const pageHeaders = { "sec-fetch-site": "same-origin" };
    expect(await (await call(reviewerPath, { headers: pageHeaders }, false)).text()).toContain(asset);
    expect(await (await call(asset, { headers: pageHeaders }, false)).text()).toBe("export {};");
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

  async function withPausedStore(check: (url: string, headers: OutgoingHttpHeaders) => Promise<void>) {
    await daemon.close();
    let resumeOpen!: () => void;
    const paused = new Promise<void>((resolve) => { resumeOpen = resolve; });
    const open = ReviewStore.open;
    const mockOpen = vi.spyOn(ReviewStore, "open").mockImplementationOnce(async (directory) => {
      await paused;
      return open(directory);
    });
    const starting = startReviewDaemon({ home, port: 0 });
    try {
      const { host, port, token } = await vi.waitFor(async () =>
        JSON.parse(await readFile(join(home, "daemon.json"), "utf8")) as typeof daemon.info);
      const url = `http://${host}:${port}`;
      const headers = { authorization: `Bearer ${token}` };
      // The page is available once the shared listener is ready, even while SQLite opens.
      await vi.waitFor(async () => {
        expect((await raw(reviewerPath, headers, url)).status).toBe(200);
      });
      await check(url, headers);
    } finally {
      resumeOpen();
      mockOpen.mockRestore();
      daemon = await starting;
    }
  }

  it("returns a startup error for review API requests until the store opens", async () => {
    await withPausedStore(async (url, headers) => {
      const response = await raw(collection, headers, url);
      expect(response.status).toBe(503);
      expect(JSON.parse(response.body)).toMatchObject({ error: { code: "starting" } });
    });
    expect(await (await call(collection)).json()).toEqual([]);
  }, 12_000);

  it("waits for the lifetime lock on both the first and concurrent stop", async () => {
    let stopping!: Promise<boolean>;
    let stoppingAgain!: Promise<boolean>;
    await withPausedStore(async () => {
      stopping = stopReviewDaemon(home);
      await vi.waitFor(async () => {
        await expect(access(join(home, "daemon.json"))).rejects.toMatchObject({ code: "ENOENT" });
      });
      await expect(access(join(home, "daemon.lock", "owner.json"))).resolves.toBeUndefined();
      stoppingAgain = stopReviewDaemon(home);
      await expect(Promise.race([stopping, stoppingAgain, sleep(150, "pending")]))
        .resolves.toBe("pending");
    });
    expect(await Promise.all([stopping, stoppingAgain])).toEqual([true, true]);
    await expectLifetimeLockReleased(home);
    daemon = await startReviewDaemon({ home, port: 0 });
    expect(await (await call(collection)).json()).toEqual([]);
  }, 12_000);

  it.each([
    { state: "exited", pid: 2 ** 31 - 1 },
    { state: "outside the kernel PID range", pid: 2 ** 32 },
    { state: "reused PID", pid: process.pid },
    { state: "stale ownerless" },
  ])("returns promptly for a lock that is $state", async ({ state, pid }) => {
    const lock = join(home, "daemon.lock");
    const ownerPath = join(lock, "owner.json");
    const owner = JSON.parse(await readFile(ownerPath, "utf8")) as { birthSignature?: string };
    await daemon.close();
    await mkdir(lock);
    if (pid === undefined) {
      const old = new Date(Date.now() - 301_000);
      await utimes(lock, old, old);
    } else {
      if (state === "reused PID") expect(owner.birthSignature).toEqual(expect.any(String));
      await writeFile(ownerPath, JSON.stringify({
        pid,
        birthSignature: state === "reused PID" ? `${owner.birthSignature}-different` : undefined,
        token: "test-lock-owner",
        createdAt: new Date().toISOString(),
      }));
    }
    await expect(Promise.race([stopReviewDaemon(home), sleep(1_000, "pending", { ref: false })]))
      .resolves.toBe(false);
  });

  it.each(["ownerless", "malformed"])("waits for an unresolved %s lock directory to clear", async (state) => {
    await daemon.close();
    const lock = join(home, "daemon.lock");
    await mkdir(lock);
    if (state === "malformed") {
      await writeFile(join(lock, "owner.json"), "{");
      // An old mtime permits recovery only for an ownerless directory.
      const old = new Date(Date.now() - 301_000);
      await utimes(lock, old, old);
    }
    const stopping = stopReviewDaemon(home);
    try {
      await expect(Promise.race([stopping, sleep(150, "pending")])).resolves.toBe("pending");
    } finally {
      await rm(lock, { recursive: true });
      await stopping;
    }
    await expect(stopping).resolves.toBe(false);
    await expectLifetimeLockReleased(home);
  });

  it.each(["absent discovery", "stale discovery", "unpublished owner"])("stops once startup publishes a matching owner and discovery (%s)", async (state) => {
    const discovery = join(home, "daemon.json");
    const owner = join(home, "daemon.lock", "owner.json");
    const publication = state === "unpublished owner" ? owner : discovery;
    const staged = join(home, "staged-discovery.json");
    // Hold one publication back to exercise each startup interval.
    await rename(publication, staged);
    if (state === "stale discovery") {
      await writeFile(discovery, JSON.stringify({ ...daemon.info, lockOwnerToken: "test-previous-lock-owner" }));
    }
    const stopping = stopReviewDaemon(home);
    try {
      await expect(Promise.race([stopping, sleep(150, "pending")])).resolves.toBe("pending");
    } finally {
      await rename(staged, publication);
      await stopping;
    }
    expect(await stopping).toBe(true);
    await expectLifetimeLockReleased(home);
  });

  it.each(["ECONNREFUSED", "HTTP 401"])("leaves a replacement running after %s", async (outcome) => {
    const original = daemon;
    const fetchRequest = globalThis.fetch;
    const send = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (url, init) => {
      await original.close();
      daemon = await startReviewDaemon({ home, port: original.info.port });
      if (outcome === "ECONNREFUSED") {
        throw new TypeError("test connection refused", { cause: { code: outcome } });
      }
      const response = await fetchRequest(url, init);
      expect(response.status).toBe(401);
      return response;
    });
    try {
      expect(await stopReviewDaemon(home)).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(await (await call(collection)).json()).toEqual([]);
    } finally {
      send.mockRestore();
    }
  });

  it("waits for teardown after two overlapping shutdown requests", async () => {
    const fetchRequest = globalThis.fetch;
    let releaseRequests!: () => void;
    const bothRequests = new Promise<void>((resolve) => { releaseRequests = resolve; });
    const responses: number[] = [];
    let requests = 0;
    let finishing!: Promise<boolean[]>;
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (++requests === 2) releaseRequests();
      await bothRequests;
      const response = await fetchRequest(url, init);
      responses.push(response.status);
      return response;
    });
    try {
      await withPausedStore(async () => {
        finishing = Promise.all([stopReviewDaemon(home), stopReviewDaemon(home)]);
        await Promise.race([finishing, vi.waitFor(() => {
          expect(requests).toBe(2);
          expect(responses).toContain(204);
        })]);
        await expect(Promise.race([finishing, sleep(150, "pending")])).resolves.toBe("pending");
      });
      expect(await finishing).toEqual([true, true]);
    } finally {
      releaseRequests();
      send.mockRestore();
      await finishing?.catch(() => undefined);
    }
    daemon = await startReviewDaemon({ home, port: 0 });
    expect(await (await call(collection)).json()).toEqual([]);
  }, 12_000);

  it("finishes if the observed owner exits and leaves its lock behind", async () => {
    const ownerPath = join(home, "daemon.lock", "owner.json");
    const owner = JSON.parse(await readFile(ownerPath, "utf8")) as { token: string };
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
    const exited = once(child, "exit");
    let acknowledgeShutdown!: () => void;
    const shutdown = new Promise<void>((resolve) => { acknowledgeShutdown = resolve; });
    const send = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
      acknowledgeShutdown();
      return new Response(null, { status: 204 });
    });
    try {
      await once(child, "spawn");
      await writeFile(ownerPath, JSON.stringify({ token: owner.token, pid: child.pid, createdAt: new Date().toISOString() }));
      const stopping = stopReviewDaemon(home);
      await expect(Promise.race([shutdown, stopping, sleep(1_000, "pending", { ref: false })]))
        .resolves.toBeUndefined();
      child.stdin.end();
      await exited;
      await expect(Promise.race([stopping, sleep(1_000, "pending", { ref: false })])).resolves.toBe(true);
      await expect(access(ownerPath)).resolves.toBeUndefined();
    } finally {
      child.stdin.end();
      await exited;
      send.mockRestore();
    }
  });

  it.each(["starting", "ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"])("retries %s before completing shutdown", async (outcome) => {
    const send = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
      if (outcome === "starting") return Response.json({ error: { code: "starting" } }, { status: 503 });
      throw new TypeError("Test request failed before delivery", { cause: { code: outcome } });
    });
    try {
      expect(await stopReviewDaemon(home)).toBe(true);
      expect(send).toHaveBeenCalledTimes(2);
      await expectLifetimeLockReleased(home);
    } finally {
      send.mockRestore();
    }
  }, 12_000);

  it("reports a timeout if the lifetime lock remains held during shutdown", async () => {
    await withPausedStore(async () => {
      await expect(stopReviewDaemon(home)).rejects.toThrow("Timed out stopping the Diffpanel daemon after 5000 ms.");
    });
  }, 12_000);
});

it.each([
  { source: "DIFFPANEL_PORT=not-a-port", env: "not-a-port", error: "DIFFPANEL_PORT" },
  { source: "DIFFPANEL_PORT=65536", env: "65536", error: "DIFFPANEL_PORT" },
  { source: "DIFFPANEL_PORT=-1", env: "-1", error: "DIFFPANEL_PORT" },
  { source: "DIFFPANEL_PORT=80", env: "80", error: "cannot use port 80" },
  { source: "--port 80 overriding DIFFPANEL_PORT=0", env: "0", port: "80", error: "cannot use port 80" },
])("rejects $source", async ({ env, port, error }) => {
  // An existing file keeps the test from opening a socket if validation regresses.
  vi.stubEnv("DIFFPANEL_HOME", fileURLToPath(import.meta.url));
  vi.stubEnv("DIFFPANEL_PORT", env);
  try {
    await expect(serve({ port })).rejects.toThrow(error);
  } finally {
    vi.unstubAllEnvs();
  }
});
