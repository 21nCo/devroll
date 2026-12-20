import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewStore } from "@diffpanel/storage/reviews";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startReviewDaemon } from "../serve/index.js";
import { runExport } from "./export-command.js";
import { clock, decisionId, mondayBundle, renderer, reportId } from "./fixture.js";

const EXPORTED_AT = "2026-12-20T09:21:00.000Z";

let home: string;
let request: ReviewRequest;
let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-export-api-"));
  request = await mondayBundle();
  const store = await ReviewStore.open(home);
  try {
    await store.publish(request);
  } finally {
    await store.close();
  }
  daemon = await startReviewDaemon({ home, port: 0, renderer, now: clock(EXPORTED_AT) });
});

afterEach(async () => {
  try {
    await daemon.close();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

const segment = () => encodeURIComponent(request.reviewId);
const call = (path: string, init: RequestInit = {}) =>
  fetch(`${daemon.url}${path}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${daemon.info.token}` }, signal: AbortSignal.timeout(8_000) });
const download = (query: string) => call(`/api/reviews/${segment()}/export?${query}`);
const exportedByCommand = async (options: { report?: string } = {}) => {
  const [html, json] = (await runExport({ reviewId: request.reviewId, ...options, out: join(home, "command") }, { home, renderer, now: clock(EXPORTED_AT) })).trimEnd().split("\n");
  return { html: await readFile(html!), json: await readFile(json!) };
};

describe("the export endpoint", () => {
  it("returns the same bytes as the command for the same review", async () => {
    const written = await exportedByCommand();
    const html = await download("format=html");
    expect(html.status).toBe(200);
    expect(Buffer.from(await html.arrayBuffer()).equals(written.html)).toBe(true);
    const json = await download("format=json");
    expect(json.status).toBe(200);
    expect(Buffer.from(await json.arrayBuffer()).equals(written.json)).toBe(true);
  });

  it("returns the same bytes as the command for one report", async () => {
    const written = await exportedByCommand({ report: reportId });
    const html = await download(`format=html&report=${reportId}`);
    expect(Buffer.from(await html.arrayBuffer()).equals(written.html)).toBe(true);
    const json = await download(`format=json&report=${reportId}&revision=1`);
    expect(Buffer.from(await json.arrayBuffer()).equals(written.json)).toBe(true);
  });

  it("serves each file as a download under its name, as data that cannot run in the daemon's origin", async () => {
    const html = await download("format=html");
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(html.headers.get("content-disposition")).toBe(`attachment; filename="${request.reviewId}-r1.html"`);
    expect(html.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    const json = await download(`format=json&report=${reportId}`);
    expect(json.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(json.headers.get("content-disposition")).toBe(`attachment; filename="${request.reviewId}-r1-${reportId}.json"`);
  });

  it("refuses what cannot be exported, naming why", async () => {
    const error = async (response: Response) => (await response.json() as { error: { code: string; message: string } }).error;
    expect(await error(await download("format=pdf"))).toMatchObject({ code: "invalid_request" });
    expect(await error(await download("format=html&report=nope"))).toMatchObject({ code: "unknown_item", message: expect.stringContaining('no item "nope"') });
    const decision = await download(`format=html&report=${decisionId(request)}`);
    expect(decision.status).toBe(400);
    expect(await error(decision)).toMatchObject({ code: "not_a_report" });
    const missing = await call(`/api/reviews/nope/export?format=html`);
    expect(missing.status).toBe(404);
    expect(await error(missing)).toMatchObject({ code: "review_not_found" });
    expect((await download("format=html&revision=7")).status).toBe(404);
    expect((await download("format=html&revision=0")).status).toBe(400);
  });

  it("needs the daemon's token", async () => {
    const response = await fetch(`${daemon.url}/api/reviews/${segment()}/export?format=html`, { signal: AbortSignal.timeout(8_000) });
    expect(response.status).toBe(401);
  });

  it("writes the files to the exports folder and says where, with the bytes the command writes", async () => {
    const written = await exportedByCommand();
    const response = await call(`/api/reviews/${segment()}/export`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision: 1 }),
    });
    expect(response.status).toBe(200);
    const answer = await response.json() as { revision: number; directory: string; files: { html: string; json: string }; paths: { html: string; json: string } };
    expect(answer).toEqual({
      revision: 1,
      directory: join(home, "exports"),
      files: { html: `${request.reviewId}-r1.html`, json: `${request.reviewId}-r1.json` },
      paths: { html: join(home, "exports", `${request.reviewId}-r1.html`), json: join(home, "exports", `${request.reviewId}-r1.json`) },
    });
    expect((await readFile(answer.paths.html)).equals(written.html)).toBe(true);
    expect((await readFile(answer.paths.json)).equals(written.json)).toBe(true);
    expect(await readdir(join(home, "exports"))).toHaveLength(2);
  });

  it("writes one report when asked, and refuses a decision item", async () => {
    const post = (body: unknown) => call(`/api/reviews/${segment()}/export`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const one = await post({ revision: 1, reportId });
    expect((await one.json() as { files: { html: string } }).files.html).toBe(`${request.reviewId}-r1-${reportId}.html`);
    const refused = await post({ revision: 1, reportId: decisionId(request) });
    expect(refused.status).toBe(400);
    expect(await readdir(join(home, "exports"))).toHaveLength(2);
  });
});
