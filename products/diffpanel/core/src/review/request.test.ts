import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  canonicalReviewJson,
  hashReviewSnapshot,
  reviewRequestSchema,
  validateReviewRequest,
  type ReviewDecisionItem,
  type ReviewRequest,
} from "../index.js";

const timestamp = "2026-01-01T00:00:00Z";
const url = "https://example.test/review";
const path = "src/example.ts";

function makeRequest(): ReviewRequest {
  const first: ReviewRequest["items"][number] = {
    id: "first-item",
    group: "changes",
    title: "Use the new reader",
    summary: "The reader now works on both inputs.",
    proposal: "Replace the legacy reader.",
    badges: ["High priority"],
    meta: [{ label: "Project", value: "Example" }],
    actions: [
      { id: "accept", kind: "accept", label: "Accept", outcome: "Use the new reader." },
      { id: "reject", kind: "reject", label: "Reject", outcome: "Keep the legacy reader." },
      { id: "delay", kind: "later", label: "Later", outcome: "Return to the item later." },
      { id: "split", kind: "custom", label: "Split", outcome: "Review the fallback separately." },
    ],
    evidence: [
      {
        type: "code",
        path,
        commit: "example-commit",
        startLine: 10,
        endLine: 11,
        focusLines: [11],
        excerpt: "export function read() {\n  return 1; }",
        url,
      },
      { type: "diff", path, patch: "-return 0;\n+return 1;" },
      { type: "link", label: "Design note", url, note: "The input contract." },
      { type: "diagram", kind: "sequence", source: "Reader->>Input: read" },
      {
        type: "issues",
        issues: [{
          identifier: "EXAMPLE-1", title: "Read the new input", url,
          state: "In progress", team: "Example team", project: "Example project",
        }],
      },
    ],
    related: [{ label: "Discussion", url }],
    links: [
      { target: "second-item", kind: "blocks" },
      { target: "external-item", kind: "depends on" },
      { target: "next-release", kind: "ships in" },
    ],
    recommended: "accept",
    recommendationReason: "Both inputs pass the contract.",
    comment: { requiredFor: ["reject"] },
    basis: [
      { kind: "git", repo: "example/repo", ref: "main", commit: "example-commit" },
      { kind: "linear", issue: "EXAMPLE-1", updatedAt: timestamp },
    ],
  };
  return {
    schema: "diffpanel.review/1",
    reviewId: "example-review",
    revision: 1,
    title: "Reader changes",
    ask: "Pick a rollout plan.",
    requestedBy: { agent: "Example agent" },
    createdAt: timestamp,
    origin: { kind: "github-pr", label: "GitHub", title: "Reader changes", url },
    context: [{ label: "Scope", url }],
    groups: [{ id: "changes", title: "Proposed changes" }],
    items: [
      first,
      {
        id: "second-item",
        group: first.group,
        title: "Document the new reader",
        summary: "The manual should describe both inputs.",
        actions: first.actions.slice(0, 2),
        recommended: "accept",
        recommendationReason: "Readers need both examples.",
        comment: { requiredFor: [] },
        basis: [],
      },
    ],
    releases: [{ id: "next-release", title: "Next release", done: false, forecast: "2026-02-01", forecastSource: "Roadmap" }],
    visuals: [
      {
        type: "graph",
        lanes: [{ releaseId: "next-release", nodes: ["first-item", "second-item", "external-item", "next-release"] }],
        externals: [{ id: "external-item", title: "Upstream reader", url }],
        edges: [{ from: "external-item", to: "first-item", kind: "blocks" }],
      },
      { type: "timeline", entries: [{ releaseId: "next-release", items: ["first-item", "second-item"] }] },
    ],
  };
}

function withValue(path: string, value: unknown): unknown {
  const segments = path.slice(2).split(/[.[\]]+/).filter(Boolean);
  const key = segments.pop()!;
  const request = makeRequest();
  const parent = segments.reduce<object>((node, segment) => Reflect.get(node, segment), request);
  Reflect.set(parent, key, value);
  return request;
}

function expectValid(input: unknown): void {
  expect(validateReviewRequest(input).errors).toEqual([]);
}

function expectInvalid(input: unknown, path: string): void {
  const result = validateReviewRequest(input);
  expect(result.valid).toBe(false);
  expect(result.errors.map((error) => error.split(": ", 1)[0])).toContain(path);
}

describe("diffpanel.review/1", () => {
  it("accepts a request with every evidence, visual, basis and action type through the package entry point", () => {
    const request = makeRequest();
    expect(reviewRequestSchema.parse(request)).toEqual(request);
    expect(validateReviewRequest(request)).toEqual({ valid: true, request, errors: [] });
  });

  it("advertises a strict request object with a typed item cap as JSON Schema", () => {
    expect(z.toJSONSchema(reviewRequestSchema, { io: "input" })).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: { items: { type: "array", maxItems: 200 } },
    });
  });

  it.each(["orca-item", "linear-issue", "github-pr", "url"])("accepts the %s origin", (kind) => {
    expectValid(withValue("$.origin.kind", kind));
  });

  it("accepts requests without origin, context, releases or visuals", () => {
    const request = makeRequest();
    delete request.origin;
    delete request.context;
    delete request.releases;
    delete request.visuals;
    delete (request.items[0] as ReviewDecisionItem).links;
    expectValid(request);
  });

  it.each<[string, unknown]>([
    ["$.schema", "diffpanel.review/2"],
    ["$.requestedBy.agent", undefined],
    ["$.revision", 0],
    ["$.createdAt", "yesterday"],
    ["$.origin.kind", "email"],
    ["$.origin.url", "file:///example.txt"],
    ["$.context[0].url", "/relative"],
    ["$.items[0].group", "missing-group"],
    ["$.items[0].evidence[0].type", "image"],
    ["$.items[0].evidence[2].url", "javascript:void(0)"],
    ["$.items[0].evidence[3].kind", "flowchart"],
    ["$.items[0].evidence[4].issues[0].url", "ftp://example.test/issue"],
    ["$.items[0].basis[0].kind", "url"],
    ["$.items[0].basis[1].updatedAt", "yesterday"],
    ["$.items[0].actions[0].kind", "skip"],
    ["$.items[0].actions[1].id", "accept"],
    ["$.items[0].recommended", "missing-action"],
    ["$.items[0].comment.requiredFor[0]", "missing-action"],
    ["$.items[0].links[0].target", "changes"],
    ["$.groups[0].titel", "Group title typo"],
    ["$.items[0].evidence[0].endline", 11],
    ["$.items[0].comment.requireFor", []],
    ["$.items[1].id", "first-item"],
    ["$.releases[0].id", "first-item"],
    ["$.visuals[0].externals[0].id", "next-release"],
    ["$.visuals[0].type", "pie"],
    ["$.visuals[0].lanes[0].releaseId", "first-item"],
    ["$.visuals[0].lanes[0].nodes[0]", "missing-node"],
    ["$.visuals[0].edges[0].from", "missing-edge-source"],
    ["$.visuals[0].edges[0].to", "missing-edge-target"],
    ["$.visuals[1].entries[0].releaseId", "second-item"],
    ["$.visuals[1].entries[0].items[0]", "external-item"],
  ])("rejects invalid input at %s", (path, value) => {
    expectInvalid(withValue(path, value), path);
  });

  it("quotes an unknown property containing a dot in its JSON path", () => {
    expectInvalid({ ...makeRequest(), "unknown.field": true }, '$["unknown.field"]');
  });

  it.each([1, 5, 6])("enforces the action bounds with %i actions", (count) => {
    const actions = Array.from({ length: count }, (_, index) => ({
      id: index ? `choice-${index}` : "accept",
      kind: "accept",
      label: "Choice",
      outcome: "Apply the choice.",
    }));
    const request = makeRequest();
    const item = request.items[0]!;
    Object.assign(item, { actions, comment: { requiredFor: [] } });
    if (count === 5) expectValid(request);
    else expectInvalid(request, "$.items[0].actions");
  });

  it("accepts 200 items and rejects a 201st", () => {
    const request = makeRequest();
    const template = request.items[1]!;
    for (let index = request.items.length; index < 200; index++) {
      request.items.push({ ...template, id: `example-item-${index}` });
    }
    expectValid(request);
    request.items.push({ ...template, id: "one-extra-item" });
    expectInvalid(request, "$.items");
  });

  it.each(["\n", "\r\n", "\r"])("accepts 400 excerpt lines and rejects a 401st with %j line endings", (ending) => {
    const path = "$.items[0].evidence[0].excerpt";
    const line = `example${ending}`;
    expectValid(withValue(path, line.repeat(400)));
    expectInvalid(withValue(path, line.repeat(401)), path);
  });

  it("enforces 2 MB on the UTF-8 JSON, including multibyte characters", () => {
    const request = makeRequest();
    request.ask = "";
    const available = 2_000_000 - Buffer.byteLength(JSON.stringify(request));
    request.ask = "é".repeat(Math.floor(available / 2)) + "a".repeat(available % 2);
    expectValid(request);
    request.ask += "é";
    expectInvalid(request, "$");
  });

  it("returns a root diagnostic for a value that cannot be JSON serialized", () => {
    const request = { ...makeRequest(), extra: {} };
    request.extra = request;
    expectInvalid(request, "$");
  });
});

describe("review snapshot", () => {
  it.each([
    { label: "schema keys", extraKeys: {}, expectedRequester: '{"agent":"Example agent"}' },
    {
      label: "mixed-case and non-ASCII keys",
      // Exercise the serializer's ordering with keys outside the strict request schema.
      extraKeys: { "é": 4, a: 3, _: 2, B: 1 },
      expectedRequester: '{"B":1,"_":2,"a":3,"agent":"Example agent","é":4}',
    },
  ])("uses compact canonical UTF-8 JSON and SHA-256 for $label", async ({ extraKeys, expectedRequester }) => {
    const request = reviewRequestSchema.parse({
      schema: "diffpanel.review/1",
      reviewId: "example-review",
      revision: 1,
      title: "Éxample",
      ask: "Choose an option.",
      requestedBy: { agent: "Example agent" },
      createdAt: timestamp,
      groups: [{ id: "a", title: "Options" }],
      items: [],
    });
    const snapshot = { ...request, requestedBy: { ...request.requestedBy, ...extraKeys } };
    const expected = '{"ask":"Choose an option.","createdAt":"2026-01-01T00:00:00Z","groups":[{"id":"a","title":"Options"}],'
      + `"items":[],"requestedBy":${expectedRequester},"reviewId":"example-review","revision":1,`
      + '"schema":"diffpanel.review/1","title":"Éxample"}';
    expect(canonicalReviewJson(snapshot)).toBe(expected);
    expect(await hashReviewSnapshot(snapshot)).toBe(createHash("sha256").update(expected).digest("hex"));
  });

  it("ignores object key order at every level and preserves array order", async () => {
    const request = makeRequest();
    const reverseKeys = (_key: string, value: unknown): unknown => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.entries(value).reverse());
    };
    const reordered: ReviewRequest = JSON.parse(JSON.stringify(request, reverseKeys));
    expect(Object.keys(reordered)).not.toEqual(Object.keys(request));
    const hash = await hashReviewSnapshot(request);
    expect(await hashReviewSnapshot(reordered)).toBe(hash);
    reordered.items.reverse();
    expect(await hashReviewSnapshot(reordered)).not.toBe(hash);
  });
});
