import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewDecisions, ReviewRequest } from "diffpanel";
import { afterEach, expect, it, vi } from "vitest";
import { mondayBundle, renderer } from "../export/fixture.js";
import { startReviewDaemon } from "./index.js";

// The addresses that require a confirmation. The plain ones are covered in confirmed-actions.test.ts.

const writtenAt = "2026-12-15T09:00:00.000Z";
const issues = { one: "EXAMPLE-1", two: "EXAMPLE-2", three: "EXAMPLE-3" };

const review: ReviewRequest = {
  schema: "diffpanel.review/1",
  reviewId: "sample-addresses",
  revision: 1,
  title: "Sample addresses",
  ask: "Pick now or later for each sample.",
  requestedBy: { agent: "test-agent" },
  createdAt: writtenAt,
  groups: [{ id: "samples", title: "Samples" }],
  items: Object.entries(issues).map(([id, issue]) => ({
    id,
    group: "samples",
    title: `Sample ${id}`,
    summary: `When to act on ${id}.`,
    recommended: "now",
    recommendationReason: "It is ready.",
    actions: [
      { id: "now", label: "Now", kind: "accept", outcome: "Act today." },
      { id: "wait", label: "Wait", kind: "later", outcome: "Act later." },
    ],
    comment: { requiredFor: [] },
    basis: [{ kind: "linear", issue, updatedAt: writtenAt }],
  })),
};

interface Snapshot { decisions: ReviewDecisions; cursor: number; lastExport: unknown }

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Starts a loopback daemon on its own store with the review published. */
async function openReview(request = review, options: { renderer?: typeof renderer } = {}) {
  const home = await mkdtemp(join(tmpdir(), "diffpanel-addresses-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));

  // Linear answers from here, so a test can make one item stale.
  const updatedAt = new Map(Object.values(issues).map((issue) => [issue, writtenAt]));
  const network = globalThis.fetch;
  vi.stubEnv("DIFFPANEL_LINEAR_API_KEY", "test-linear-key");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (input !== "https://api.linear.app/graphql") return network(input, init);
    const nodes = [...updatedAt].map(([identifier, at]) => ({ identifier, updatedAt: at }));
    return Response.json({ data: { issues: { nodes } } });
  });

  const daemon = await startReviewDaemon({ home, port: 0, ...options });
  cleanups.push(() => daemon.close());
  const headers = { "content-type": "application/json", authorization: `Bearer ${daemon.info.token}` };
  const root = `${daemon.url}/api/reviews`;
  const post = (path: string, body: unknown) =>
    network(root + path, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8_000) });

  const act = (action: string, fields: object = {}) => post(`/${request.reviewId}/${action}`, { revision: 1, ...fields });
  const current = async () => {
    const response = await network(`${root}/${request.reviewId}`, { headers, signal: AbortSignal.timeout(8_000) });
    return await response.json() as Snapshot;
  };
  expect((await post("", request)).status).toBe(200);
  return {
    home,
    act,
    current,
    save: async (action: string, fields: object) => expect((await act(action, fields)).status).toBe(200),
    /** What the Submit sheet sends: the decisions as they are now. */
    confirmation: async () => (await current()).decisions.decisions
      .map(({ itemId, actionId, decidedAt }) => ({ itemId, actionId, decidedAt })),
    /** The daemon refuses the request with this code and writes neither a decision nor an event. */
    refuses: async (action: string, fields: object, code: string) => {
      const before = await current();
      const refused = await act(action, fields);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code } });
      expect(await current()).toEqual(before);
    },
    move: (issue: string) => updatedAt.set(issue, "2026-12-16T11:25:00.000Z"),
  };
}

it("accepts the rest for the confirmed plan, and refuses a changed plan", async () => {
  const { act, current, refuses, save } = await openReview();
  await save("decide", { itemId: "one", actionId: "wait" });
  await refuses("accept-rest-confirmed", { confirmedItemIds: ["one", "two", "three"] }, "plan_changed");

  const accepted = await act("accept-rest-confirmed", { confirmedItemIds: ["two", "three"] });
  expect(accepted.status).toBe(200);
  const { cursor, ...decisions } = await accepted.json() as ReviewDecisions & { cursor: number };
  expect(decisions).toMatchObject({ state: "open", open: [] });
  expect(await current()).toMatchObject({ decisions, cursor });
});

it("submits the confirmed decisions, and refuses a changed or an empty set", async () => {
  const { act, confirmation, refuses, save } = await openReview();
  await save("decide", { itemId: "one", actionId: "now" });
  const outdated = await confirmation();
  await save("decide", { itemId: "two", actionId: "now" });
  await refuses("submit-confirmed", { confirmedDecisions: outdated }, "decisions_changed");

  await save("clear", { itemId: "one" });
  await save("clear", { itemId: "two" });
  await refuses("submit-confirmed", { confirmedDecisions: outdated }, "no_decisions");
  await refuses("submit-confirmed", { confirmedDecisions: [] }, "no_decisions");

  await save("decide", { itemId: "three", actionId: "now" });
  const submitted = await act("submit-confirmed", { confirmedDecisions: await confirmation() });
  expect(submitted.status).toBe(200);
  expect(await submitted.json()).toMatchObject({ state: "submitted" });
});

it.each([
  ["accept-rest-confirmed", {}, "confirmedItemIds"],
  ["accept-rest-confirmed", { confirmedItemIds: null }, "confirmedItemIds"],
  ["accept-rest-confirmed", { confirmedDecisions: [] }, "confirmedItemIds"],
  ["submit-confirmed", {}, "confirmedDecisions"],
  ["submit-confirmed", { confirmedDecisions: null }, "confirmedDecisions"],
  ["submit-confirmed", { seenStale: [], confirmedItemIds: ["one"] }, "confirmedDecisions"],
])("answers 400 and writes nothing when %s gets %j", async (action, fields, missing) => {
  const { act, current, save } = await openReview();
  await save("decide", { itemId: "one", actionId: "now" });
  const before = await current();
  const refused = await act(action, fields);
  expect(refused.status).toBe(400);
  expect((await refused.json() as { error: { message: string } }).error.message).toContain(missing);
  expect(await current()).toEqual(before);
});

it("returns newly stale items and keeps the review open", async () => {
  const { act, confirmation, current, move, save } = await openReview();
  await save("decide", { itemId: "one", actionId: "now" });
  const confirmedDecisions = await confirmation();
  move(issues.two);
  const guarded = await act("submit-confirmed", { seenStale: [], confirmedDecisions });
  expect(guarded.status).toBe(200);
  expect(await guarded.json()).toMatchObject({ state: "open", stale: ["two"], basisCheck: { newlyStale: ["two"] } });
  expect((await current()).decisions.state).toBe("open");

  const submitted = await act("submit-confirmed", { seenStale: ["two"], confirmedDecisions });
  expect(await submitted.json()).toMatchObject({ state: "submitted", stale: ["two"] });
});

it("exports the backup after a successful submit", async () => {
  // Only a review with a report is backed up on Submit.
  const bundle = await mondayBundle();
  const { confirmation, current, home, save } = await openReview(bundle, { renderer });
  await save("accept-rest-confirmed", { confirmedItemIds: (await current()).decisions.open });
  expect((await current()).lastExport).toBeNull();
  await save("submit-confirmed", { confirmedDecisions: await confirmation() });

  const paths = {
    html: join(home, "exports", `${bundle.reviewId}-r1.html`),
    json: join(home, "exports", `${bundle.reviewId}-r1.json`),
  };
  expect((await current()).lastExport).toMatchObject({ revision: 1, scope: { kind: "review" }, paths });
  await Promise.all([access(paths.html), access(paths.json)]);
});
