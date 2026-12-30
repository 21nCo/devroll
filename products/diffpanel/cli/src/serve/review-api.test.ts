import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, writeFileSync } from "node:fs";
import { access, link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { request as httpRequest, Server, type OutgoingHttpHeaders } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AssetStore } from "@diffpanel/storage";
import { ReviewStore, type ReviewEvent, type StoredDecisionReview } from "@diffpanel/storage/reviews";
import type { ReviewDecisionItem, ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serve, startReviewDaemon, stopReviewDaemon } from "./index.js";
import { TINY_PNGS } from "../testing/tiny-pngs.js";

const reviewId = "rollout/phase #2";
const reviewerPath = `/r/${encodeURIComponent(reviewId)}`;
const collection = "/api/reviews";
const review = `${collection}${reviewerPath.slice(2)}`;
const events = `${review}/events`;
const stopTimeoutMessage = "Timed out stopping the Diffpanel daemon after 5000 ms";
const stoppedDuringStartup = "Diffpanel daemon stopped during startup.";

async function expectMissing(path: string) {
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
}

function expectLifetimeLockReleased(home: string) {
  return expectMissing(join(home, "daemon.lock"));
}

async function expectStopPending(...stops: Promise<unknown>[]) {
  await expect(Promise.race([...stops, sleep(150, "pending")])).resolves.toBe("pending");
}

function settlesWithin(...promises: Promise<unknown>[]) {
  return Promise.race([...promises, sleep(1_000, "pending", { ref: false })]);
}

function fixture(revision = 1, id = reviewId): ReviewRequest & { items: ReviewDecisionItem[] } {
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

describe("Diffpanel daemon home ownership", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "diffpanel-serve-home-"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")("refuses another account's exports folder before writing", async () => {
    const exports = join(root, "exports");
    const existing = join(exports, "keep.html");
    await mkdir(exports, { mode: 0o770 });
    await writeFile(existing, "Keep this export.");
    const { mode, uid } = await stat(exports);
    const statSync = fs.statSync;
    const owner = vi.spyOn(fs, "statSync").mockImplementation((path, options) => {
      const entry = statSync(path, options);
      if (path === exports && entry) entry.uid = uid + 1;
      return entry;
    });
    syncBuiltinESMExports();
    try {
      await expect(startReviewDaemon({ home: root, port: 0 }).then((daemon) => daemon.close())).rejects.toThrow(
        `${exports} belongs to another account. Set DIFFPANEL_HOME to a folder you own.`,
      );
    } finally {
      owner.mockRestore();
      syncBuiltinESMExports();
    }
    expect(await readdir(root)).toEqual(["exports"]);
    expect(await readdir(exports)).toEqual(["keep.html"]);
    expect((await stat(exports)).mode).toBe(mode);
    expect(await readFile(existing, "utf8")).toBe("Keep this export.");
  });

  it.skipIf(process.platform === "win32")("finds the daemon with serve --stop when started using linked/../library", async () => {
    const target = join(root, "physical", "target");
    await mkdir(target, { recursive: true });
    await symlink(target, join(root, "linked"));
    const home = [root, "linked", "..", "library"].join(sep);
    vi.stubEnv("DIFFPANEL_HOME", home);
    const daemon = await startReviewDaemon({ home, port: 0 });
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      await serve({ stop: true });
      expect(stdout).toHaveBeenCalledWith("Diffpanel daemon stopped.\n");
      await expectLifetimeLockReleased(home);
    } finally {
      stdout.mockRestore();
      await daemon.close();
    }
  });
});

describe("Diffpanel review HTTP contract", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-serve-test-"));
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    try {
      await daemon?.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  function interceptShutdownFetch(
    impl: (url: string, init: RequestInit | undefined, forward: typeof fetch) => Promise<Response>,
    { repeat = false } = {},
  ) {
    const fetchRequest = globalThis.fetch;
    const forward: typeof fetch = (url, init) =>
      fetchRequest(url, { ...init, signal: AbortSignal.timeout(3_000) });
    const send = vi.fn((url: string, init?: RequestInit) => forward(url, init));
    const intercept = (url: string, init?: RequestInit) => impl(url, init, forward);
    if (repeat) send.mockImplementation(intercept);
    else send.mockImplementationOnce(intercept);
    vi.spyOn(globalThis, "fetch").mockImplementation((url, init) =>
      typeof url === "string" && url.endsWith("/shutdown") ? send(url, init) : fetchRequest(url, init));
    return send;
  }

  async function forwardAcceptedShutdown(forward: typeof fetch, url: string, init?: RequestInit) {
    expect((await forward(url, init)).status).toBe(204);
  }

  function call(path: string, init: RequestInit = {}, native = true): Promise<Response> {
    const headers = new Headers(init.headers);
    if (native) headers.set("authorization", `Bearer ${daemon.info.token}`);
    return fetch(`${daemon.url}${path}`, { signal: AbortSignal.timeout(8_000), ...init, headers });
  }

  async function expectNoReviews(init?: RequestInit, native = true) {
    const response = await call(collection, init, native);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  }

  async function startOnEphemeralPort() {
    daemon = await startReviewDaemon({ home, port: 0 });
  }

  async function expectEmptyReviewDaemonAfterRestart() {
    await startOnEphemeralPort();
    await expectNoReviews();
  }

  async function expectStopWaitsFor(release: () => Promise<void>): Promise<boolean> {
    const stopping = stopReviewDaemon(home);
    try {
      await expectStopPending(stopping);
    } finally {
      await release();
      await stopping;
    }
    return stopping;
  }

  // Node's fetch owns Sec-Fetch-Mode and normalizes Host.
  function raw(path: string, headers: OutgoingHttpHeaders, url = daemon.url, method = "GET"): Promise<{ status: number | undefined; body: string }> {
    return new Promise((resolve, reject) => {
      const request = httpRequest(`${url}${path}`, { method, headers, signal: AbortSignal.timeout(3_000) }, (response) => {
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

  function seriesReview(id: string, instanceDate?: string): ReviewRequest {
    return {
      schema: "diffpanel.review/1", reviewId: id, revision: 1, title: `Status ${id}`, ask: "Read the status.",
      requestedBy: { agent: "Test operator" }, createdAt: "2026-06-01T08:00:00Z", groups: [],
      items: [{
        id: "status", type: "report", title: `Status of ${id}`, summary: "Ran.",
        report: { source: "Test routine", blocks: [], series: { id: "daily/status", title: "Daily status" }, ...(instanceDate && { instanceDate }) },
      }],
    };
  }

  it("lists the instances of a report series newest first and refuses a second one on the same date", async () => {
    for (const [id, date] of [["monday", "2026-06-01"], ["wednesday", "2026-06-03"], ["tuesday", "2026-06-02"]] as const) {
      expect((await post(collection, seriesReview(id, date))).status).toBe(200);
    }
    const listed = await call(`/api/series/${encodeURIComponent("daily/status")}`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      id: "daily/status", title: "Daily status",
      instances: [
        { reviewId: "wednesday", itemId: "status", title: "Status of wednesday", date: "2026-06-03" },
        { reviewId: "tuesday", itemId: "status", title: "Status of tuesday", date: "2026-06-02" },
        { reviewId: "monday", itemId: "status", title: "Status of monday", date: "2026-06-01" },
      ],
    });

    const refused = await post(collection, seriesReview("another-tuesday", "2026-06-02"));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: {
      code: "series_instance_conflict", message: "Series daily/status already has an instance on 2026-06-02",
    } });
    expect((await call("/api/reviews/another-tuesday")).status).toBe(404);
  });

  it("answers an empty list for an unknown series and needs the daemon token", async () => {
    const empty = await call("/api/series/nothing");
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ id: "nothing", title: null, instances: [] });
    expect((await call("/api/series/nothing", {}, false)).status).toBe(401);
  });

  describe("archive", () => {
    const base = (id: string) => `${collection}/${encodeURIComponent(id)}`;
    const ids = async (query = "") => ((await (await call(`${collection}${query}`)).json()) as { reviewId: string }[]).map((entry) => entry.reviewId).sort();
    const submit = async (id: string) => {
      expect((await post(`${base(id)}/submit`, { revision: 1 })).status).toBe(200);
    };

    it("archives and restores a review, hides it by default and lists it on request, both calls idempotent", async () => {
      await seed();
      await seed(1, "other", "/r/other", `${collection}/other`);
      expect(await ids()).toEqual(["other", reviewId]);

      for (let again = 0; again < 2; again += 1) expect((await post(`${review}/archive`, {})).status).toBe(204);
      expect(await ids()).toEqual(["other"]);
      expect(await ids("?includeArchived=false")).toEqual(["other"]);
      expect(await ids("?includeArchived=true")).toEqual(["other", reviewId]);
      const archived = (await (await call(`${collection}?includeArchived=true`)).json() as { reviewId: string; archivedAt?: string; archivedBy?: string }[])
        .find((entry) => entry.reviewId === reviewId);
      expect(archived).toMatchObject({ archivedBy: "owner", archivedAt: expect.any(String) });

      // Reads, decisions and waits keep working on an archived review.
      expect((await getReview()).decisions.state).toBe("open");
      expect((await mutate("decide", { itemId: "east", actionId: "now" })).status).toBe(200);
      await submit(reviewId);

      for (let again = 0; again < 2; again += 1) expect((await post(`${review}/unarchive`, {})).status).toBe(204);
      expect(await ids()).toEqual(["other", reviewId]);
      const restored = (await (await call(collection)).json() as { reviewId: string; archivedAt?: string }[]).find((entry) => entry.reviewId === reviewId);
      expect(restored?.archivedAt).toBeUndefined();
    });

    it("refuses an unknown review, a bad list flag and a call without the daemon token", async () => {
      for (const action of ["archive", "unarchive"]) {
        const missing = await post(`${base("missing")}/${action}`, {});
        expect(missing.status).toBe(404);
        expect(await missing.json()).toMatchObject({ error: { code: "review_not_found" } });
      }
      expect((await call(`${collection}?includeArchived=yes`)).status).toBe(400);
      await seed();
      expect((await call(`${review}/archive`, { method: "POST" }, false)).status).toBe(401);
      expect((await call(`${review}/archive`)).status).toBe(405);
      expect(await ids()).toEqual([reviewId]);
    });

    it("archives and restores every run of a series, and answers an unknown series with 404", async () => {
      for (const [id, date] of [["monday", "2026-06-01"], ["tuesday", "2026-06-02"]] as const) {
        expect((await post(collection, seriesReview(id, date))).status).toBe(200);
      }
      await seed();
      const series = `/api/series/${encodeURIComponent("daily/status")}`;
      for (let again = 0; again < 2; again += 1) {
        const archived = await post(`${series}/archive`, {});
        expect(archived.status).toBe(200);
        expect(await archived.json()).toEqual({ seriesId: "daily/status", reviewIds: ["monday", "tuesday"] });
      }
      expect(await ids()).toEqual([reviewId]);
      expect(await (await call(series)).json()).toMatchObject({ archivedBy: "owner", archivedAt: expect.any(String) });

      expect((await post(`${series}/unarchive`, {})).status).toBe(200);
      expect((await post(`${series}/unarchive`, {})).status).toBe(200);
      expect(await ids()).toEqual(["monday", reviewId, "tuesday"]);
      expect(await (await call(series)).json()).not.toHaveProperty("archivedAt");

      for (const action of ["archive", "unarchive"]) {
        const missing = await post(`/api/series/nothing/${action}`, {});
        expect(missing.status).toBe(404);
        expect(await missing.json()).toMatchObject({ error: { code: "series_not_found" } });
      }
    });

    it("saves the auto-archive age, defaults to 30 days and refuses an unknown value", async () => {
      const put = (body: unknown) => call("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const days = async () => ((await (await call("/api/settings")).json()) as { autoArchiveDays: number | null }).autoArchiveDays;
      expect(await days()).toBe(30);
      for (const value of [14, 90, null, 30]) {
        const saved = await put({ autoArchiveDays: value });
        expect(saved.status).toBe(200);
        expect(await saved.json()).toMatchObject({ autoArchiveDays: value });
        expect(await days()).toBe(value);
      }
      expect((await put({ autoArchiveDays: null })).status).toBe(200);
      for (const value of [0, 7, 31, "30", "never", true, [], {}]) {
        expect((await put({ autoArchiveDays: value })).status, JSON.stringify(value)).toBe(400);
      }
      expect(await days()).toBeNull();
      // Other settings leave the age alone.
      expect((await put({ editor: null })).status).toBe(200);
      expect(await days()).toBeNull();
      await daemon.close();
      await startOnEphemeralPort();
      expect(await days()).toBeNull();
    });

    describe("auto-archive pass", () => {
      const DAY = 86_400_000;
      const hour = 3_600_000;
      const restart = async (now: () => Date) => {
        await daemon.close();
        daemon = await startReviewDaemon({ home, port: 0, now });
      };

      afterEach(() => { vi.useRealTimers(); });

      it("runs at start and every hour with the saved age, and stops when the server closes", async () => {
        await seed();
        await seed(1, "newer", "/r/newer", `${collection}/newer`);
        await submit(reviewId);
        await daemon.close();

        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        let clock = Date.now() + 31 * DAY;
        daemon = await startReviewDaemon({ home, port: 0, now: () => new Date(clock) });
        // The start-up pass archives the submitted review that is older than 30 days and leaves the open one.
        // Poll in real time: vi.waitFor would advance the fake clock towards the next hourly pass.
        for (let tries = 0; (await ids()).length !== 1 && tries < 100; tries += 1) await sleep(50);
        expect(await ids()).toEqual(["newer"]);
        expect(await ids("?includeArchived=true")).toEqual(["newer", reviewId]);
        const archived = (await (await call(`${collection}?includeArchived=true`)).json() as { reviewId: string; archivedBy?: string }[])
          .find((entry) => entry.reviewId === reviewId);
        expect(archived?.archivedBy).toBe("auto");

        // The pass at the next hour sees a review submitted since, and the age saved since.
        await submit("newer");
        expect((await call("/api/settings", {
          method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ autoArchiveDays: 14 }),
        })).status).toBe(200);
        // 15 days after `newer` was submitted: past the saved 14 days, inside the default 30.
        clock = Date.now() + 15 * DAY;
        await vi.advanceTimersByTimeAsync(hour - 1);
        expect(await ids()).toEqual(["newer"]);
        await vi.advanceTimersByTimeAsync(1);
        for (let tries = 0; (await ids()).length !== 0 && tries < 100; tries += 1) await sleep(50);
        expect(await ids()).toEqual([]);

        expect(vi.getTimerCount()).toBe(1);
        await daemon.close();
        expect(vi.getTimerCount()).toBe(0);
      });

      it("stops the hourly timer as soon as a shutdown request is accepted, while a request is still open", async () => {
        await daemon.close();
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        await startOnEphemeralPort();
        expect(vi.getTimerCount()).toBe(1);
        // A write whose body never ends keeps the daemon from finishing its close.
        const open = httpRequest(`${daemon.url}${collection}`, {
          method: "POST", headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json", "content-length": "1000" },
        });
        open.on("error", () => undefined);
        open.write("{");
        await sleep(100);
        try {
          expect((await call("/shutdown", { method: "POST" })).status).toBe(204);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          open.destroy();
        }
      });

      it("never archives when the age is Never", async () => {
        await seed();
        await submit(reviewId);
        expect((await call("/api/settings", {
          method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ autoArchiveDays: null }),
        })).status).toBe(200);
        await restart(() => new Date(Date.now() + 400 * DAY));
        await sleep(100);
        expect(await ids()).toEqual([reviewId]);
      });

      it("keeps serving when a pass fails", async () => {
        await seed();
        await daemon.close();
        const written = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        // A settings path that cannot be read as a file makes the pass fail.
        await mkdir(join(home, "settings.json"));
        await startOnEphemeralPort();
        await vi.waitFor(() => expect(written).toHaveBeenCalledWith(expect.stringContaining("auto-archive failed")));
        expect(await ids()).toEqual([reviewId]);
      });
    });
  });

  it("serves the host editor report and rescans on demand", async () => {
    const first = await call("/api/host");
    expect(first.status).toBe(200);
    const info = await first.json() as { kind: string; scannedAt: string; editors: unknown[] };
    expect(info.kind).toBe("diffpanel.host/1");
    expect(Array.isArray(info.editors)).toBe(true);
    expect(await (await call("/api/host")).json()).toEqual(info);
    await sleep(5);
    const rescan = await call("/api/host/rescan", { method: "POST" });
    expect(rescan.status).toBe(200);
    const next = await rescan.json() as { scannedAt: string };
    expect(Date.parse(next.scannedAt)).toBeGreaterThan(Date.parse(info.scannedAt));
    expect((await call("/api/host", {}, false)).status).toBe(401);
  });

  it("saves host settings and repository folders across a daemon restart", async () => {
    const json = { "content-type": "application/json" };
    const put = (path: string, body: unknown) => call(path, { method: "PUT", headers: json, body: JSON.stringify(body) });
    const folder = join(home, "checkout");
    expect((await put("/api/settings", { roots: [join(home, "code")], editor: "zed" })).status).toBe(200);
    expect((await put("/api/repositories/folder", { repository: "octo/widget", folder })).status).toBe(200);
    expect((await put("/api/settings", { editor: "emacs" })).status).toBe(400);
    expect((await put("/api/repositories/folder", { repository: "../x", folder })).status).toBe(400);
    expect((await put("/api/repositories/folder", { repository: "octo/widget", folder: "relative" })).status).toBe(400);
    expect((await call("/api/settings", { method: "PUT", body: "{}" })).status).toBe(415);
    await daemon.close();
    await startOnEphemeralPort();
    const settings = await (await call("/api/settings")).json() as { editor: string; roots: string[]; currentEditor: string | null };
    expect(settings).toMatchObject({ editor: "zed", roots: [join(home, "code")] });
    const report = await (await call("/api/repositories")).json();
    expect(report).toEqual({
      kind: "diffpanel.repositories/1",
      repositories: [{ repository: "octo/widget", folder, source: "set" }],
    });
    expect((await call("/api/settings", {}, false)).status).toBe(401);
  });

  it("saves the appearance across a daemon restart, defaults to system and refuses an unknown value", async () => {
    const put = (body: unknown) => call("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const appearance = async () => ((await (await call("/api/settings")).json()) as { appearance: string }).appearance;
    expect(await appearance()).toBe("system");
    for (const value of ["light", "system", "dark"]) {
      const saved = await put({ appearance: value });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ appearance: value });
      expect(await appearance()).toBe(value);
    }
    for (const value of ["sepia", "Dark", "", null, 1, {}]) {
      expect((await put({ appearance: value })).status, JSON.stringify(value)).toBe(400);
    }
    // Other settings leave it alone.
    expect((await put({ editor: null })).status).toBe(200);
    await daemon.close();
    await startOnEphemeralPort();
    expect(await appearance()).toBe("dark");
  });

  it("re-checks git bases on request and before submit, and reports newly stale items", async () => {
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const git = (folder: string, ...args: string[]) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8", env }).trim();
    const commit = (folder: string, text: string) => {
      writeFileSync(join(folder, "a.txt"), text);
      git(folder, "add", "a.txt");
      git(folder, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "Change a.txt");
      return git(folder, "rev-parse", "HEAD");
    };
    const remote = join(home, "remote");
    const checkout = join(home, "checkout");
    mkdirSync(remote);
    git(remote, "init", "-q", "-b", "main");
    const base = commit(remote, "one\n");
    execFileSync("git", ["clone", "-q", remote, checkout], { env, stdio: "ignore" });
    const request = fixture();
    request.items[0]!.basis = [{ kind: "git", repo: "octo/widget", ref: "main", commit: base }];
    request.items[0]!.evidence = [{ type: "code", path: "a.txt", commit: base, startLine: 1, endLine: 1, excerpt: "one" }];
    expect((await post(collection, request)).status).toBe(200);
    const put = (path: string, body: unknown) => call(path, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await put("/api/repositories/folder", { repository: "octo/widget", folder: checkout })).status).toBe(200);

    const open = await (await mutate("recheck")).json() as { decisions: { stale: string[] }; basisCheck: { items: unknown[] } };
    expect(open.decisions.stale).toEqual([]);
    expect(open.basisCheck.items).toMatchObject([{ itemId: "east", status: "current" }]);

    commit(remote, "two\n");
    const moved = await (await mutate("recheck")).json() as typeof open;
    expect(moved.decisions.stale).toEqual(["east"]);
    expect(moved.basisCheck.items).toMatchObject([{ itemId: "east", status: "stale", checks: [{ change: { files: [{ path: "a.txt" }] } }] }]);
    expect((await (await call(review)).json() as { decisions: { stale: string[] } }).decisions.stale).toEqual(["east"]);

    // Submit re-reads the bases: a head that moved back clears the item, a new one is reported.
    git(remote, "reset", "-q", "--hard", base);
    const cleared = await (await mutate("submit")).json() as { state: string; stale: string[]; basisCheck: { newlyStale: string[] } };
    expect(cleared).toMatchObject({ state: "submitted", stale: [], basisCheck: { newlyStale: [] } });
    expect((await mutate("reopen")).status).toBe(200);
    commit(remote, "three\n");
    const stale = await (await mutate("submit")).json() as typeof cleared;
    expect(stale).toMatchObject({ stale: ["east"], basisCheck: { newlyStale: ["east"] } });
    // An outdated revision is refused before any git work.
    expect((await mutate("reopen")).status).toBe(200);
    expect((await post(collection, fixture(2))).status).toBe(200);
    expect((await mutate("recheck")).status).toBe(409);
  });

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

  it("returns the saved event cursor with successful decision POSTs", async () => {
    await seed();
    const steps = [
      { action: "decide", fields: { itemId: "east", actionId: "now" } },
      { action: "change", fields: { itemId: "east", actionId: "later", comment: "Wait for the load test." } },
      { action: "clear", fields: { itemId: "east" } },
      { action: "accept-rest" },
      { action: "submit", basisCheck: { newlyStale: [], items: [] } },
      { action: "reopen" },
    ];

    let cursor = (await getReview()).cursor;
    for (const { action, fields, basisCheck } of steps) {
      const response = await mutate(action, fields);
      expect(response.status).toBe(200);
      const snapshot = await getReview();
      expect(snapshot.cursor).toBeGreaterThan(cursor);
      cursor = snapshot.cursor;
      expect(await response.json()).toEqual({
        ...snapshot.decisions, cursor, ...(basisCheck && { basisCheck }),
      });
    }

    const before = await getReview();
    const refused = await mutate("decide", { itemId: "east", actionId: "now" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      schemaVersion: 1, error: { code: "already_decided", message: "already-decided" },
    });
    expect(await getReview()).toEqual(before);
  });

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

  it("uses listed review links for dot, tilde, literal marker and ordinary IDs", async () => {
    const cases = [
      ["~x", "~~x", "~x"],
      ["~~x", "~~~x", "~~x"],
      [".", "~.", ":."],
      ["..", "~..", ":.."],
      [":..", "%3A..", "%3A.."],
      ["ordinary-review", "ordinary-review", "ordinary-review"],
    ] as const;
    const published = [];
    for (const [id, page, api] of cases) {
      const receipt = await seed(1, id, `/r/${page}`, `${collection}/${api}`);
      published.push(expect.objectContaining({
        reviewId: id, revision: 1, state: "open", title: fixture().title,
        createdAt: fixture().createdAt, submittedAt: null, url: receipt.url, apiUrl: receipt.apiUrl,
      }));
    }
    const response = await call(collection);
    expect(response.status).toBe(200);
    const listed = await response.json() as { reviewId: string; url: string; apiUrl: string }[];
    expect(listed).toHaveLength(cases.length);
    expect(listed).toEqual(expect.arrayContaining(published));
    for (const { reviewId: id, url, apiUrl } of listed) {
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
    await expectNoReviews();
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
    await expectNoReviews();
  });

  it("opens a posted page and serves packaged assets and refuses the API without the key", async () => {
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
    const sibling = join(build, "sibling.js");
    await writeFile(sibling, "// Inside the web directory but beside assets");
    await symlink(sibling, join(build, "assets", "sibling.js"));
    await symlink(join("..", "..", "sibling.js"), join(build, "assets", "nested", "relative.js"));
    expect((await call("/assets/sibling.js", { headers: pageHeaders }, false)).status).toBe(404);
    expect((await call("/assets/nested/relative.js", { headers: pageHeaders }, false)).status).toBe(404);
    await writeFile(join(build, "assets", "nested", "target.js"), "export const linked = true;");
    await symlink("target.js", join(build, "assets", "nested", "linked.js"));
    expect(await (await call("/assets/nested/linked.js", { headers: pageHeaders }, false)).text())
      .toBe("export const linked = true;");
    expect((await call(collection, { headers: pageHeaders }, false)).status).toBe(401);
    const published = await call(collection, {
      method: "POST", headers: { ...pageHeaders, origin: daemon.url, "content-type": "application/json" },
      body: JSON.stringify(fixture()),
    }, false);
    expect(published.status).toBe(401);
    const stop = await call("/shutdown", { method: "POST", headers: { ...pageHeaders, origin: daemon.url } }, false);
    expect(stop.status).toBe(401);
  });

  it("serves the schema page and JSON assets", async () => {
    const build = join(home, "web");
    const pageHeaders = { "sec-fetch-site": "same-origin" };
    await mkdir(join(build, "assets"), { recursive: true });
    await writeFile(join(build, "index.html"), "<title>Schema shell</title>");
    await writeFile(join(build, "assets", "example.json"), '{"schema":"diffpanel.review/1"}');
    const page = await raw("/schema", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" });
    expect(page.status).toBe(200);
    expect(page.body).toContain("Schema shell");
    expect((await call("/schema/", { headers: pageHeaders }, false)).status).toBe(404);
    const json = await call("/assets/example.json", { headers: pageHeaders }, false);
    expect(json.status).toBe(200);
    expect(json.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await json.json()).toEqual({ schema: "diffpanel.review/1" });
  });

  it("serves the archive page", async () => {
    const build = join(home, "web");
    await mkdir(build, { recursive: true });
    await writeFile(join(build, "index.html"), "<title>Archive shell</title>");
    const page = await raw("/archive", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" });
    expect(page.status).toBe(200);
    expect(page.body).toContain("Archive shell");
    expect((await call("/archive/", { headers: { "sec-fetch-site": "same-origin" } }, false)).status).toBe(404);
  });

  it("refuses an assets directory that resolves to the web root", async () => {
    const build = join(home, "web");
    const pageHeaders = { "sec-fetch-site": "same-origin" };
    await mkdir(build, { recursive: true });
    await writeFile(join(build, "index.html"), "<title>Linked root</title>");
    await writeFile(join(build, "sibling.js"), "// Inside the web directory but beside assets");
    await symlink(".", join(build, "assets"));
    expect((await call("/assets/sibling.js", { headers: pageHeaders }, false)).status).toBe(404);
    expect(await (await call(reviewerPath, { headers: pageHeaders }, false)).text()).toContain("Linked root");
  });

  it.runIf(process.platform === "linux")("refuses an assets directory whose real name is not UTF-8", async () => {
    const build = join(home, "web");
    const pageHeaders = { "sec-fetch-site": "same-origin" };
    const encoded = (name: string | Buffer) => Buffer.concat([Buffer.from(`${build}/`), Buffer.from(name)]);
    const invalid = Buffer.concat([Buffer.from("bundle"), Buffer.from([0xff])]);
    await mkdir(encoded(invalid), { recursive: true });
    await mkdir(encoded("bundle\uFFFD"), { recursive: true });
    await writeFile(Buffer.concat([encoded("bundle\uFFFD"), Buffer.from("/app.js")]), "// Decoded name, not the link target");
    await symlink(invalid, encoded("assets"));
    expect((await call("/assets/app.js", { headers: pageHeaders }, false)).status).toBe(404);
  });

  it("names the occupied port and stops the discovered daemon with an open event stream", async () => {
    const collisionHome = join(home, "second");
    await expect(startReviewDaemon({ home: collisionHome, port: daemon.info.port }))
      .rejects.toThrow(`port ${daemon.info.port} is already in use`);
    await expectMissing(join(collisionHome, "daemon.json"));
    const discovery = join(home, "daemon.json");
    expect(JSON.parse(await readFile(discovery, "utf8"))).toMatchObject({
      host: "127.0.0.1", port: daemon.info.port, token: daemon.info.token,
    });

    await seed();
    const stream = await subscribe();
    expect(await stopReviewDaemon(home)).toBe(true);
    expect((await stream.read()).done).toBe(true);
    await daemon.closed;
    await expectMissing(discovery);
    expect(await stopReviewDaemon(home)).toBe(false);
  }, 12_000);

  async function withPausedStore(
    check: (url: string, headers: OutgoingHttpHeaders) => Promise<void>,
    start = startOnEphemeralPort,
  ) {
    await daemon.close();
    let resumeOpen!: () => void;
    const paused = new Promise<void>((resolve) => { resumeOpen = resolve; });
    const open = ReviewStore.open;
    let checkPassed = false;
    const mockOpen = vi.spyOn(ReviewStore, "open").mockImplementationOnce(async (directory) => {
      await paused;
      // Force startup cleanup if a failed assertion left a foreground serve running.
      if (!checkPassed) throw new Error("Paused-store check failed");
      return open(directory);
    });
    const starting = start();
    void starting.catch(() => undefined);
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
      checkPassed = true;
    } finally {
      resumeOpen();
      mockOpen.mockRestore();
      if (checkPassed) await starting;
      else await starting.catch(() => undefined);
    }
  }

  async function expectStartupStopped(starting: Promise<void>) {
    await expect(starting).rejects.toThrow(stoppedDuringStartup);
    await expectLifetimeLockReleased(home);
  }

  function withStoppedStartup(check: () => Promise<void>) {
    return withPausedStore(check, () => expectStartupStopped(startOnEphemeralPort()));
  }

  it("returns a startup error for review API requests until the store opens", async () => {
    await withPausedStore(async (url, headers) => {
      const response = await raw(collection, headers, url);
      expect(response.status).toBe(503);
      expect(JSON.parse(response.body)).toMatchObject({ error: { code: "starting" } });
    });
    await expectNoReviews();
  }, 12_000);

  it("waits for the lifetime lock on both the first and concurrent stop", async () => {
    let stopping!: Promise<boolean>;
    let stoppingAgain!: Promise<boolean>;
    await withStoppedStartup(async () => {
      stopping = stopReviewDaemon(home);
      await vi.waitFor(() => expectMissing(join(home, "daemon.json")));
      await expect(access(join(home, "daemon.lock", "owner.json"))).resolves.toBeUndefined();
      stoppingAgain = stopReviewDaemon(home);
      await expectStopPending(stopping, stoppingAgain);
    });
    expect(await Promise.all([stopping, stoppingAgain])).toEqual([true, true]);
    await expectEmptyReviewDaemonAfterRestart();
  }, 12_000);

  it("keeps stdout free of a review URL when serve stops before the store opens", async () => {
    vi.stubEnv("DIFFPANEL_HOME", home);
    const stdout = vi.spyOn(process.stdout, "write");
    try {
      await withPausedStore(async (url, headers) => {
        expect((await raw("/shutdown", headers, url, "POST")).status).toBe(204);
      }, () => expectStartupStopped(serve({ port: "0" })));
      expect(stdout).not.toHaveBeenCalledWith(expect.stringMatching(/^http:\/\/127\.0\.0\.1:/));
    } finally {
      stdout.mockRestore();
      vi.unstubAllEnvs();
    }
    await expectEmptyReviewDaemonAfterRestart();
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
    await expect(settlesWithin(stopReviewDaemon(home))).resolves.toBe(false);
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
    expect(await expectStopWaitsFor(() => rm(lock, { recursive: true }))).toBe(false);
    await expectLifetimeLockReleased(home);
  });

  it.each([
    "absent discovery", "stale discovery", "corrupt discovery", "unreadable discovery", "unpublished owner",
  ])("stops once startup publishes a matching owner and discovery (%s)", async (state) => {
    const discovery = join(home, "daemon.json");
    const owner = join(home, "daemon.lock", "owner.json");
    const publication = state === "unpublished owner" ? owner : discovery;
    const staged = join(home, "staged-discovery.json");
    // Hold one publication back to exercise each startup interval.
    await rename(publication, staged);
    if (state === "stale discovery") {
      await writeFile(discovery, JSON.stringify({ ...daemon.info, lockOwnerToken: "test-previous-lock-owner" }));
    } else if (state === "corrupt discovery") {
      await writeFile(discovery, "{");
    } else if (state === "unreadable discovery") {
      await symlink(discovery, discovery);
    }
    expect(await expectStopWaitsFor(() => rename(staged, publication))).toBe(true);
    await expectLifetimeLockReleased(home);
  });

  it.each(["ECONNREFUSED", "HTTP 401"])("leaves a replacement running after %s", async (outcome) => {
    const original = daemon;
    const send = interceptShutdownFetch(async (url, init, forward) => {
      await original.close();
      daemon = await startReviewDaemon({ home, port: original.info.port });
      if (outcome === "ECONNREFUSED") {
        throw new TypeError("test connection refused", { cause: { code: outcome } });
      }
      return forward(url, init);
    });
    const [stopped] = await Promise.allSettled([stopReviewDaemon(home)]);
    // The stop can finish as soon as the original releases its lock. Join the
    // simulated replacement request separately before using the new daemon.
    const request = send.mock.results[0]?.value;
    if (outcome === "ECONNREFUSED") {
      await expect(request).rejects.toMatchObject({ cause: { code: outcome } });
    } else {
      expect((await request)?.status).toBe(401);
    }
    expect(stopped).toEqual({ status: "fulfilled", value: true });
    expect(send).toHaveBeenCalledTimes(1);
    await expectNoReviews();
  });

  it("waits for teardown after two overlapping shutdown requests", async () => {
    let releaseRequests!: () => void;
    const bothRequests = new Promise<void>((resolve) => { releaseRequests = resolve; });
    const responses: number[] = [];
    let requests = 0;
    let finishing!: Promise<boolean[]>;
    interceptShutdownFetch(async (url, init, forward) => {
      if (++requests === 2) releaseRequests();
      await bothRequests;
      const response = await forward(url, init);
      responses.push(response.status);
      return response;
    }, { repeat: true });
    try {
      await withStoppedStartup(async () => {
        finishing = Promise.all([stopReviewDaemon(home), stopReviewDaemon(home)]);
        await Promise.race([finishing, vi.waitFor(() => {
          expect(requests).toBe(2);
          expect(responses).toContain(204);
        })]);
        await expectStopPending(finishing);
      });
      expect(await finishing).toEqual([true, true]);
    } finally {
      releaseRequests();
      await finishing?.catch(() => undefined);
    }
    await expectEmptyReviewDaemonAfterRestart();
  }, 12_000);

  it.each(["refusal", "stalled request"])("waits for lock release after discovery disappears (%s)", async (outcome) => {
    let markDisappearance!: () => void;
    const discoveryGone = new Promise<void>((resolve) => { markDisappearance = resolve; });
    let requestSignal: AbortSignal | null | undefined;
    let stopping: Promise<boolean> | undefined;
    interceptShutdownFetch(async (url, init, forward) => {
      requestSignal = init?.signal;
      await forwardAcceptedShutdown(forward, url, init);
      await vi.waitFor(() => expectMissing(join(home, "daemon.json")));
      markDisappearance();
      // Model the outcome from a listener that reused the port during SQLite cleanup.
      const refusal = new Response(null, { status: 401 });
      return outcome === "refusal" ? refusal : sleep(10_000, refusal, { signal: requestSignal!, ref: false });
    });
    try {
      await withStoppedStartup(async () => {
        stopping = stopReviewDaemon(home);
        await expect(settlesWithin(discoveryGone, stopping)).resolves.toBeUndefined();
        await expectStopPending(stopping);
      });
      await expect(settlesWithin(stopping!)).resolves.toBe(true);
      await expectLifetimeLockReleased(home);
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      await stopping?.catch(() => undefined);
    }
  }, 12_000);

  it("waits out a refusal received while the daemon is still draining HTTP connections", async () => {
    const blocker = httpRequest(`${daemon.url}${collection}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.info.token}`,
        "content-type": "application/json",
        "content-length": "2",
        expect: "100-continue",
      },
      signal: AbortSignal.timeout(3_000),
    });
    const reading = once(blocker, "continue");
    // Cleanup can disconnect the still-incomplete request.
    blocker.on("error", () => undefined);
    blocker.flushHeaders();
    const send = interceptShutdownFetch(async (url, init, forward) => {
      await forwardAcceptedShutdown(forward, url, init);
      // The listening socket is gone, but the upload above keeps discovery published.
      await access(join(home, "daemon.json"));
      return new Response(null, { status: 401 });
    });
    let stopped: Promise<PromiseSettledResult<boolean>[]> | undefined;
    try {
      await reading;
      stopped = Promise.allSettled([stopReviewDaemon(home)]);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect((await send.mock.results[0]!.value).status).toBe(401);
      await expectStopPending(stopped);
    } finally {
      blocker.destroy();
      await stopped;
    }
    expect(await stopped).toEqual([{ status: "fulfilled", value: true }]);
    await expectLifetimeLockReleased(home);
  }, 12_000);

  it("waits for lock release after a refusal even when discovery remains for three seconds", async () => {
    const send = interceptShutdownFetch(async () => {
      await access(join(home, "daemon.json"));
      return new Response(null, { status: 401 });
    });
    const stopping = stopReviewDaemon(home);
    try {
      await expect(Promise.race([stopping, sleep(3_100, "pending", { ref: false })])).resolves.toBe("pending");
      await access(join(home, "daemon.json"));
    } finally {
      await daemon.close();
      await stopping.catch(() => undefined);
    }
    expect(await stopping).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    await expectLifetimeLockReleased(home);
  }, 12_000);

  it.each([
    { scenario: "immediate refusal", delay: 0, status: 401, cli: false },
    { scenario: "delayed refusal", delay: 3_750, status: 401, cli: false },
    { scenario: "CLI stop refusal", delay: 0, status: 401, cli: true },
    { scenario: "internal shutdown response", delay: 0, status: 503, cli: false },
  ])("reports the HTTP status in the timeout message and cause after $scenario", async ({ delay, status, cli }) => {
    const send = interceptShutdownFetch(async (_url, init) => {
      await sleep(delay, undefined, { signal: init?.signal ?? undefined });
      return status === 503 ? Response.json({ error: { code: "internal" } }, { status }) : new Response(null, { status });
    });
    vi.stubEnv("DIFFPANEL_HOME", home);
    const reason = `Diffpanel daemon refused to stop (HTTP ${status}).`;
    try {
      const stopping = cli ? serve({ stop: true }) : stopReviewDaemon(home);
      await expect(stopping).rejects.toMatchObject({
        message: `${stopTimeoutMessage}: ${reason}`,
        cause: { message: reason },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(send).toHaveBeenCalledTimes(1);
    await expectNoReviews();
  }, 12_000);

  it("finishes if the observed owner exits and leaves its lock behind", async () => {
    const ownerPath = join(home, "daemon.lock", "owner.json");
    const owner = JSON.parse(await readFile(ownerPath, "utf8")) as { token: string };
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
    const exited = once(child, "exit");
    let acknowledgeShutdown!: () => void;
    const shutdown = new Promise<void>((resolve) => { acknowledgeShutdown = resolve; });
    interceptShutdownFetch(async () => {
      acknowledgeShutdown();
      return new Response(null, { status: 204 });
    });
    try {
      await once(child, "spawn");
      await writeFile(ownerPath, JSON.stringify({ token: owner.token, pid: child.pid, createdAt: new Date().toISOString() }));
      const stopping = stopReviewDaemon(home);
      await expect(settlesWithin(shutdown, stopping)).resolves.toBeUndefined();
      child.stdin.end();
      await exited;
      await expect(settlesWithin(stopping)).resolves.toBe(true);
      await expect(access(ownerPath)).resolves.toBeUndefined();
    } finally {
      child.stdin.end();
      await exited;
    }
  });

  it.each(["starting", "ECONNREFUSED", "ECONNRESET", "EPIPE", "UND_ERR_SOCKET"])("retries %s before completing shutdown", async (outcome) => {
    const send = interceptShutdownFetch(async () => {
      if (outcome === "starting") return Response.json({ error: { code: "starting" } }, { status: 503 });
      throw new TypeError("Test request failed before delivery", { cause: { code: outcome } });
    });
    expect(await stopReviewDaemon(home)).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    await expectLifetimeLockReleased(home);
  }, 12_000);

  it("retries the same daemon after a retryable transport failure and an unreadable discovery file", async () => {
    const discovery = join(home, "daemon.json");
    const backup = join(home, "backup-discovery.json");
    const unreadable = join(home, "unreadable-discovery.json");
    await link(discovery, backup);
    await symlink(discovery, unreadable);
    const send = interceptShutdownFetch(async () => {
      // Replace discovery atomically so there is no ENOENT interval.
      await rename(unreadable, discovery);
      throw new TypeError("Test connection reset", { cause: { code: "ECONNRESET" } });
    });
    const stopping = stopReviewDaemon(home);
    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      await expect(send.mock.results[0]?.value).rejects.toMatchObject({ cause: { code: "ECONNRESET" } });
      await expectStopPending(stopping);
    } finally {
      await rename(backup, discovery);
      await stopping.catch(() => undefined);
    }
    expect(await stopping).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toBe(send.mock.calls[0]?.[0]);
    expect(send.mock.calls[1]?.[1]?.headers).toEqual(send.mock.calls[0]?.[1]?.headers);
    await expectLifetimeLockReleased(home);
  }, 12_000);

  it("reports a timeout if the lifetime lock remains held during shutdown", async () => {
    await withStoppedStartup(async () => {
      await expect(stopReviewDaemon(home)).rejects.toHaveProperty("message", `${stopTimeoutMessage}.`);
    });
  }, 12_000);

  it.each(["{}", "test-daemon-token is not JSON"])("reports invalid discovery without exposing its contents (%s)", async (contents) => {
    await writeFile(join(home, "daemon.json"), contents);
    await expect(stopReviewDaemon(home)).rejects.toMatchObject({
      message: `${stopTimeoutMessage}: Invalid Diffpanel daemon file`,
      cause: { message: "Invalid Diffpanel daemon file" },
    });
  }, 12_000);

  it("releases the listener and lock without opening the store if the assigned port is blocked", async () => {
    await daemon.close();
    const address = vi.spyOn(Server.prototype, "address").mockReturnValueOnce({
      address: "127.0.0.1", family: "IPv4", port: 6000,
    });
    const open = vi.spyOn(ReviewStore, "open");
    try {
      // Clean up the real listener even if startup unexpectedly succeeds.
      const start = startReviewDaemon({ home, port: 0 }).then((running) => running.close());
      await expect(start).rejects.toThrow("cannot use port 6000");
      expect(open).not.toHaveBeenCalled();
      expect(address.mock.contexts[0]).toMatchObject({ listening: false });
    } finally {
      address.mockRestore();
      open.mockRestore();
    }
    await expectMissing(join(home, "daemon.json"));
    await expectLifetimeLockReleased(home);
    await expectEmptyReviewDaemonAfterRestart();
  });

  it("refuses publish with asset_missing and JSON paths when screenshot refs are absent, and publishes once added", async () => {
    const withShots = (shots: Array<{ id: string; before: string | null; after: string | null }>) => {
      const req = fixture();
      req.items[0] = {
        ...req.items[0]!,
        evidence: [{
          type: "screenshots",
          id: "ui",
          title: "UI changes",
          for: { items: ["hunk-1"] },
          shots: shots.map(({ id, before, after }) => ({
            id, label: `Shot ${id}`, viewport: { width: 1280, height: 800 }, before, after,
          })),
        }],
      };
      return req;
    };

    const missingOne = `sha256:${"e".repeat(64)}`;
    const missingTwo = `sha256:${"f".repeat(64)}`;
    const single = await post(collection, withShots([{ id: "one", before: missingOne, after: null }]));
    expect(single.status).toBe(400);
    expect(await single.json()).toEqual({
      schemaVersion: 1,
      error: {
        code: "asset_missing",
        message: "Missing library assets: $.items[0].evidence[0].shots[0].before",
        paths: ["$.items[0].evidence[0].shots[0].before"],
      },
    });

    const both = await post(collection, withShots([{ id: "pair", before: missingOne, after: missingTwo }]));
    expect(both.status).toBe(400);
    expect(await both.json()).toMatchObject({
      schemaVersion: 1,
      error: {
        code: "asset_missing",
        paths: [
          "$.items[0].evidence[0].shots[0].before",
          "$.items[0].evidence[0].shots[0].after",
        ],
      },
    });

    const assets = await AssetStore.open(home);
    let beforeRef: string;
    let afterRef: string;
    try {
      beforeRef = (await assets.addBytes(TINY_PNGS[0]!)).asset.ref;
      afterRef = (await assets.addBytes(TINY_PNGS[1]!)).asset.ref;
    } finally {
      assets.close();
    }

    const okResponse = await post(collection, withShots([{ id: "pair", before: beforeRef, after: afterRef }]));
    expect(okResponse.status).toBe(200);

    // Reads never re-check the asset library.
    const cleanup = await AssetStore.open(home);
    try {
      await cleanup.remove(beforeRef);
    } finally {
      cleanup.close();
    }
    const readBack = await call(review);
    expect(readBack.status).toBe(200);
  });
});

it.each([
  { source: "DIFFPANEL_PORT=not-a-port", env: "not-a-port", error: "DIFFPANEL_PORT" },
  { source: "DIFFPANEL_PORT=65536", env: "65536", error: "DIFFPANEL_PORT" },
  { source: "DIFFPANEL_PORT=-1", env: "-1", error: "DIFFPANEL_PORT" },
  { source: "DIFFPANEL_PORT=80", env: "80", error: "cannot use port 80" },
  { source: "--port 80 overriding DIFFPANEL_PORT=0", env: "0", port: "80", error: "cannot use port 80" },
  { source: "DIFFPANEL_PORT=6000", env: "6000", error: "cannot use port 6000" },
  { source: "--port 6000", env: "0", port: "6000", error: "cannot use port 6000" },
  { source: "DIFFPANEL_PORT=10080", env: "10080", error: "cannot use port 10080" },
  { source: "--port 10080", env: "0", port: "10080", error: "cannot use port 10080" },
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
