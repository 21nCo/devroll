import type { ReviewDecisionItem, ReviewRequest } from "diffpanel";
import { describe, expect, it, vi } from "vitest";
import { cleanEnvironment } from "../host/repositories.js";
import { checkBases } from "./combine.js";
import { checkLinearBases, linearKeyFromEnvironment, probeLinear, LINEAR_BATCH_SIZE } from "./linear-basis.js";

const KEY = "test-linear-key-not-real";

type Basis = ReviewDecisionItem["basis"];

function request(...bases: Basis[]): ReviewRequest {
  return {
    schema: "diffpanel.review/1", reviewId: "r", revision: 1, title: "Test", ask: "Choose.",
    requestedBy: { agent: "Test" }, createdAt: "2026-06-01T08:00:00Z",
    groups: [{ id: "g", title: "G" }],
    items: bases.map((basis, index) => ({
      id: `item-${index}`, group: "g", title: "Item", summary: "Summary",
      actions: [
        { id: "a", kind: "accept" as const, label: "Accept", outcome: "Accept." },
        { id: "b", kind: "reject" as const, label: "Reject", outcome: "Reject." },
      ],
      recommended: "a", recommendationReason: "Because.", comment: { requiredFor: [] }, basis,
    })),
  };
}

const linear = (issue: string, updatedAt = "2026-06-01T08:00:00Z"): Basis => [{ kind: "linear", issue, updatedAt }];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Answers a filtered issue list from a table of current `updatedAt` values; unreadable issues are left out. */
function recorded(current: Record<string, string | null>) {
  return vi.fn(async (_url: unknown, init?: RequestInit) => {
    const { variables } = JSON.parse(String(init?.body)) as {
      variables: { filter: { or: Array<{ team: { key: { eqIgnoreCase: string } }; number: { eq: number } }> } };
    };
    const nodes = variables.filter.or.flatMap(({ team, number }) => {
      const identifier = `${team.key.eqIgnoreCase.toUpperCase()}-${number.eq}`;
      const updatedAt = current[identifier];
      return updatedAt ? [{ id: `id-${identifier}`, identifier, updatedAt }] : [];
    });
    return json({ data: { issues: { nodes } } });
  });
}

describe("Linear basis check", () => {
  it("marks an issue stale only when it changed after the basis", async () => {
    const fetch = recorded({ "ROLL-1": "2026-06-02T08:00:00Z", "ROLL-2": "2026-06-01T08:00:00Z", "ROLL-3": "2026-05-01T08:00:00Z" });
    const result = await checkLinearBases(
      request(linear("ROLL-1"), linear("ROLL-2"), linear("roll-3")), { apiKey: KEY, fetch: fetch as never });
    expect(result.map(({ status }) => status)).toEqual(["stale", "current", "current"]);
    expect(result[0]).toMatchObject({ covered: true, checks: [{ issue: "ROLL-1", status: "stale" }] });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.linear.app/graphql");
    expect((init?.headers as Record<string, string>).authorization).toBe(KEY);
  });

  it("batches up to 50 identifiers per request and shares repeated ones", async () => {
    const count = LINEAR_BATCH_SIZE + 5;
    const current = Object.fromEntries(Array.from({ length: count }, (_, index) => [`ROLL-${index + 1}`, "2026-06-01T08:00:00Z"]));
    const fetch = recorded(current);
    const bases = Array.from({ length: count }, (_, index) => linear(`ROLL-${index + 1}`));
    const result = await checkLinearBases(request(...bases, linear("ROLL-1")), { apiKey: KEY, fetch: fetch as never });
    expect(result).toHaveLength(count + 1);
    expect(result.every(({ status }) => status === "current")).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    const sizes = fetch.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { variables: { filter: { or: unknown[] } } }).variables.filter.or.length);
    expect(sizes.sort()).toEqual([5, 50]);
  });

  it("leaves items not re-checked, never stale, when there is no key", async () => {
    const fetch = vi.fn();
    const [item] = await checkLinearBases(request(linear("ROLL-1")), { fetch: fetch as never });
    expect(item).toMatchObject({ status: "not-rechecked", checks: [{ reason: "No Linear key." }] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports a rejected key, a server error and a timeout as not re-checked, without the key", async () => {
    const cases: Array<[string, typeof fetch, string]> = [
      ["401", (async () => json({ errors: [{ message: `bad ${KEY}` }] }, 401)) as never, "Linear refused the key."],
      ["500", (async () => new Response(`oops ${KEY}`, { status: 500 })) as never, "Linear answered HTTP 500."],
      ["network", (async () => { throw new Error(`connect failed with ${KEY}`); }) as never, "Linear could not be reached."],
      ["not json", (async () => new Response(`<html>${KEY}</html>`)) as never, "Linear's answer was not JSON."],
      ["timeout", ((_: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error(`aborted ${KEY}`)));
      })) as never, "Linear did not answer within the time limit."],
    ];
    for (const [, fetch, reason] of cases) {
      const result = await checkLinearBases(request(linear("ROLL-1")), { apiKey: KEY, fetch, timeoutMs: 20 });
      expect(result[0]).toMatchObject({ status: "not-rechecked", checks: [{ reason }] });
      expect(JSON.stringify(result)).not.toContain(KEY);
    }
  });

  it("names an issue the key cannot read without failing the others", async () => {
    const fetch = recorded({ "ROLL-2": "2026-06-02T08:00:00Z" });
    const result = await checkLinearBases(request(linear("ROLL-1"), linear("ROLL-2")), { apiKey: KEY, fetch: fetch as never });
    expect(result.map(({ status }) => status)).toEqual(["not-rechecked", "stale"]);
  });

  it("compares a second-precision basis time at second precision", async () => {
    const fetch = recorded({ "ROLL-1": "2026-06-01T08:00:00.123Z", "ROLL-2": "2026-06-01T08:00:01.000Z" });
    const result = await checkLinearBases(request(linear("ROLL-1"), linear("ROLL-2")), { apiKey: KEY, fetch: fetch as never });
    expect(result.map(({ status }) => status)).toEqual(["current", "stale"]);
  });

  it("finds an issue that moved teams by looking it up on its own", async () => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { id?: string } };
      return variables.id === "ROLL-12"
        ? json({ data: { issue: { updatedAt: "2026-06-02T08:00:00Z" } } })
        : json({ data: { issues: { nodes: [] } } });
    });
    const [moved, gone] = await checkLinearBases(request(linear("ROLL-12"), linear("ROLL-13")), { apiKey: KEY, fetch: fetch as never });
    expect(moved!.status).toBe("stale");
    expect(gone!.status).toBe("not-rechecked");
  });

  it("looks up a moved issue that follows ten found ones, and names a failed lookup", async () => {
    const found = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`ROLL-${index + 1}`, "2026-06-01T08:00:00Z"]));
    const list = recorded(found);
    const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { id?: string } };
      if (variables.id === "ROLL-11") return json({ data: { issue: { updatedAt: "2026-06-02T08:00:00Z" } } });
      if (variables.id === "ROLL-12") return new Response("busy", { status: 429 });
      return list(url, init);
    });
    const bases = Array.from({ length: 12 }, (_, index) => linear(`ROLL-${index + 1}`));
    const result = await checkLinearBases(request(...bases), { apiKey: KEY, fetch: fetch as never });
    expect(result[10]).toMatchObject({ status: "stale" });
    expect(result[11]).toMatchObject({ status: "not-rechecked", checks: [{ reason: "Linear answered HTTP 429." }] });
  });

  const missingReason = "Linear has no issue by this name for this key.";
  const failureReason = "Linear reported an error.";
  const internalError = { message: `Server detail ${KEY}`, extensions: { type: "internal error" } };
  const notFoundError = { extensions: { code: "ENTITY_NOT_FOUND" } };

  it.each([
    { name: "an explicitly null issue", body: { data: { issue: null } }, reason: missingReason },
    { name: "an entity-not-found error", body: { data: null, errors: [notFoundError] }, reason: missingReason },
    { name: "a missing issue input error", body: { data: null, errors: [{
      message: "Entity not found: Issue", extensions: { code: "INPUT_ERROR" },
    }] }, reason: missingReason },
    { name: "an unrelated input error", body: { data: null, errors: [{
      message: `Bad input ${KEY}`, extensions: { code: "INPUT_ERROR" },
    }] }, reason: failureReason },
    { name: "an authentication error", body: { errors: [{ extensions: { type: "authentication error" } }] }, reason: "Linear refused the key." },
    { name: "an internal error with partial data", body: {
      data: { issue: { updatedAt: "2026-06-02T08:00:00Z" } }, errors: [internalError],
    }, reason: failureReason },
    { name: "mixed not-found and internal errors", body: { data: null, errors: [notFoundError, internalError] }, reason: failureReason },
  ])("reports $name in an HTTP 200 lookup without affecting other issues", async ({ body, reason }) => {
    const list = recorded({ "ROLL-2": "2026-06-02T08:00:00Z" });
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(list).mockResolvedValueOnce(json(body));
    const [missing, found] = await checkLinearBases(request(linear("ROLL-1"), linear("ROLL-2")), { apiKey: KEY, fetch });
    expect(missing).toMatchObject({ status: "not-rechecked", checks: [{ reason }] });
    expect(found).toMatchObject({ status: "stale" });
    expect(JSON.stringify(missing)).not.toContain(KEY);
  });

  it("does not send a malformed identifier to Linear", async () => {
    const fetch = recorded({});
    const [item] = await checkLinearBases(request(linear("ROLL-1) { id } query x(")), { apiKey: KEY, fetch: fetch as never });
    expect(item!.status).toBe("not-rechecked");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("joins git and Linear results for one item, and does not clear what it did not check", async () => {
    const fetch = recorded({ "ROLL-1": "2026-06-02T08:00:00Z" });
    const both: Basis = [{ kind: "linear", issue: "ROLL-1", updatedAt: "2026-06-01T08:00:00Z" }, { kind: "git", repo: "octo/widget", ref: "main", commit: "abcdef1" }];
    const [item] = await checkBases(request(both), () => null, { apiKey: KEY, fetch: fetch as never });
    expect(item).toMatchObject({ status: "stale", covered: true });
    expect(item!.checks).toHaveLength(2);
  });

  it("reads the key from the environment and treats blank as none", () => {
    expect(linearKeyFromEnvironment({ DIFFPANEL_LINEAR_API_KEY: ` ${KEY}\n` })).toBe(KEY);
    expect(linearKeyFromEnvironment({ DIFFPANEL_LINEAR_API_KEY: "  " })).toBeUndefined();
    expect(linearKeyFromEnvironment({})).toBeUndefined();
  });
});

describe("child processes", () => {
  it("never inherit the Linear key", () => {
    vi.stubEnv("DIFFPANEL_LINEAR_API_KEY", KEY);
    expect(cleanEnvironment()).not.toHaveProperty("DIFFPANEL_LINEAR_API_KEY");
    vi.unstubAllEnvs();
  });
});

describe("Linear probe", () => {
  it("reports a working key without printing it", async () => {
    const fetch = vi.fn(async () => json({ data: { issues: { nodes: [{ identifier: "ROLL-1" }] } } }));
    expect(await probeLinear({ apiKey: KEY, fetch: fetch as never })).toEqual({ ok: true });
  });

  it("reports a missing, wrong or failing key", async () => {
    expect(await probeLinear({})).toMatchObject({ ok: false, reason: expect.stringContaining("not set") });
    const wrong = await probeLinear({ apiKey: KEY, fetch: (async () => json({}, 401)) as never });
    expect(wrong).toEqual({ ok: false, reason: "Linear refused the key." });
    const failing = await probeLinear({ apiKey: KEY, fetch: (async () => { throw new Error(KEY); }) as never });
    expect(JSON.stringify(failing)).not.toContain(KEY);
    expect(failing.ok).toBe(false);
  });
});
