import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  createReviewDecisions,
  inlineReportLinks,
  REPORT_BLOCK_TYPES,
  reduceReviewDecisions,
  reportLinks,
  reviewRequestJsonSchema,
  validateReviewRequest,
  type ReportBlock,
  type ReviewRequest,
  type ReviewRequestItem,
} from "../index.js";

const at = "2026-01-05T06:00:00Z";
const url = "https://example.test/report";

type Json = Record<string, unknown>;

/** A bundle with a main report, a child report and one decision raised by the child. */
function makeRequest(blocks: unknown[] = []): Json {
  return {
    schema: "diffpanel.review/1",
    reviewId: "example-bundle",
    revision: 1,
    title: "Example weekly bundle",
    ask: "Read the reports and decide the open item.",
    requestedBy: { agent: "Example agent" },
    createdAt: at,
    bundle: { title: "Example week", main: "main-report", period: "1 to 5 Jan" },
    groups: [{ id: "follow-ups", title: "Follow-ups" }],
    items: [
      {
        id: "main-report",
        type: "report",
        title: "Example pulse",
        summary: "Everything ran.",
        report: {
          source: "Example routine",
          icon: "pulse",
          run: { at, status: "success", note: "On time.", previous: "2025-12-29T06:00:00Z" },
          glance: { label: "Runs", value: "12", link: { to: "child-report" } },
          blocks: [
            { type: "text", id: "intro", text: "See [the child](r:child-report) and [its rows](r:child-report#row-a)." },
            { type: "report", to: "child-report", note: "One partial run." },
            ...blocks,
          ],
        },
      },
      {
        id: "child-report",
        type: "report",
        title: "Example child",
        summary: "One run was partial.",
        report: {
          source: "Example tool",
          parent: "main-report",
          blocks: [
            {
              type: "table",
              title: "Runs",
              columns: [{ label: "Name", sort: "text" }, { label: "Minutes", align: "right", sort: "number" }],
              rows: [{ id: "row-a", cells: ["Alpha", "3"], sort: [null, 3], tone: "warn" }],
              filter: true,
            },
            { type: "decision", item: "rerun" },
          ],
        },
      },
      {
        id: "rerun",
        group: "follow-ups",
        fromReport: "child-report",
        title: "Rerun the partial job",
        summary: "One job stopped early.",
        actions: [
          { id: "run", kind: "accept", label: "Run", outcome: "Run it now." },
          { id: "skip", kind: "reject", label: "Skip", outcome: "Wait for next week." },
        ],
        recommended: "run",
        recommendationReason: "It is cheap.",
        comment: { requiredFor: [] },
        basis: [],
      },
    ],
  };
}

const link = { to: "child-report", at: "row-a" };

/** One valid example of every block type, sections and columns holding others. */
const exampleBlocks: Record<(typeof REPORT_BLOCK_TYPES)[number], unknown[]> = {
  text: [{ type: "text", text: "Plain text with [a page](https://example.test/page)." }],
  stats: [{
    type: "stats",
    items: [{ label: "Merged", value: "5", delta: { text: "+2", dir: "up", good: true }, note: "Week", tone: "ok", link }],
  }],
  list: [
    { type: "list", style: "bullets", items: [{ text: "One line" }] },
    { type: "list", title: "Moves", style: "changes", items: [{ id: "move-a", text: "Up a bit", dir: "up", good: true }] },
    { type: "list", style: "attention", items: [{ id: "watch-a", text: "See [row](r:child-report#row-a)", tone: "warn", link }], empty: "Nothing" },
  ],
  chart: [
    { type: "chart", kind: "bar", title: "Bars", unit: "runs", series: [{ label: "A", value: 3, prev: 2, tone: "info", link }] },
    { type: "chart", kind: "line", title: "Lines", x: ["Mon", "Tue"], series: [{ label: "A", values: [1, 2] }] },
    { type: "chart", kind: "stacked", title: "Stacks", categories: ["Mon"], series: [{ label: "A", values: [4], tone: "ok" }] },
    { type: "chart", kind: "area", title: "Areas", unit: "%", max: 100, x: ["Mon"], series: [{ label: "A", values: [80], tone: "ok" }] },
    { type: "chart", kind: "pie", title: "Slices", unit: "h", series: [{ label: "A", value: 0 }, { label: "B", value: 2.5, tone: "warn", link }] },
    { type: "chart", kind: "donut", title: "Ring", series: [{ label: "A", value: 4, link: { url } }] },
    {
      type: "chart", kind: "scatter", title: "Points", xLabel: "Lines", yLabel: "Hours",
      series: [{ label: "A", tone: "info", points: [{ x: -1, y: 2, label: "One", link }, { x: 3, y: -4.5 }] }],
    },
    {
      type: "chart", kind: "combined", title: "Mixed", unit: "PRs", max: 10, x: ["W1", "W2"],
      series: [
        { label: "A", as: "bar", values: [10, 2] }, { label: "B", as: "line", values: [1, -2], tone: "ok" }, { label: "C", as: "area", values: [0, 1] },
      ],
    },
    {
      type: "chart", kind: "timeline", title: "Day", day: "Mon", from: "06:00", to: "18:00",
      rows: [{ label: "Job", time: "06:30", status: "partial", link }],
    },
    {
      type: "chart", kind: "graph", title: "Graph",
      nodes: [{ id: "n1", label: "Start", sub: "first" }, { id: "n2", label: "End", link }],
      edges: [{ from: "n1", to: "n2" }],
    },
  ],
  table: [{ type: "table", title: "Table", columns: [{ label: "Name" }], rows: [{ cells: ["x"] }], note: "Note" }],
  checklist: [{ type: "checklist", title: "Steps", items: [{ text: "Step", done: true, note: "ok", link }] }],
  section: [{ type: "section", id: "more", title: "More", collapsed: true, note: "Extra", blocks: [{ type: "text", text: "Inside" }] }],
  columns: [{ type: "columns", blocks: [{ type: "text", text: "Left" }, { type: "text", text: "Right" }] }],
  report: [{ type: "report", to: "child-report" }],
  decision: [{ type: "decision", item: "rerun" }],
  code: [{ type: "code", path: "src/example.ts", commit: "example-commit", startLine: 1, endLine: 1, excerpt: "x" }],
  diff: [{ type: "diff", path: "src/example.ts", patch: "-a\n+b" }],
  link: [{ type: "link", label: "Page", url }],
  diagram: [{ type: "diagram", kind: "sequence", source: "A->>B: hi" }],
  issues: [{ type: "issues", issues: [{ identifier: "EXAMPLE-1", title: "Example", url, state: "Done", team: "Example" }] }],
};

function expectValid(input: unknown): void {
  expect(validateReviewRequest(input).errors).toEqual([]);
}

function expectError(input: unknown, path: string, message?: RegExp): void {
  const result = validateReviewRequest(input);
  expect(result.valid).toBe(false);
  const found = result.errors.filter((error) => error.split(": ", 1)[0] === path);
  expect(found, result.errors.join("\n")).not.toEqual([]);
  if (message) expect(found.join("\n")).toMatch(message);
}

/** The request with `edit` applied to a fresh copy. */
function edited(edit: (request: Json & { items: Json[] }) => void): Json {
  const request = makeRequest() as Json & { items: Json[] };
  edit(request);
  return request;
}

const reportOf = (item: Json) => item.report as Json & { blocks: Json[] };

describe("report items in diffpanel.review/1", () => {
  it.each(REPORT_BLOCK_TYPES)("accepts a %s block", (type) => {
    expectValid(makeRequest(exampleBlocks[type]));
  });

  it("keeps decision items without a type as decision items", () => {
    const result = validateReviewRequest(makeRequest());
    expect(result.valid).toBe(true);
    if (!result.valid) return;
    expect(result.request.items.map((item: ReviewRequestItem) => item.type ?? "decision"))
      .toEqual(["report", "report", "decision"]);
  });

  it("accepts a standalone report without a bundle", () => {
    expectValid(edited((request) => {
      delete request.bundle;
      request.items = [request.items[0]!];
      reportOf(request.items[0]!).blocks = [{ type: "text", text: "Alone" }];
      delete reportOf(request.items[0]!).glance;
    }));
  });

  it("rejects an unknown block type", () => {
    expectError(makeRequest([{ type: "poll", text: "Pick one" }]), "$.items[0].report.blocks[2].type");
  });

  it("rejects a link to that names no item", () => {
    expectError(makeRequest([{ type: "stats", items: [{ label: "A", value: "1", link: { to: "missing" } }] }]),
      "$.items[0].report.blocks[2].items[0].link.to", /Unknown link target/);
  });

  it("rejects an inline link that names no item", () => {
    expectError(makeRequest([{ type: "text", text: "See [it](r:missing)." }]),
      "$.items[0].report.blocks[2].text", /r:missing/);
  });

  it.each([" note", ""])("checks links inside an unclosed target before %j", (suffix) => {
    const text = `[draft](r:old[go](r:missing)${suffix}`;
    expect(inlineReportLinks(text)).toEqual([{ to: "missing" }]);
    expectError(makeRequest([{ type: "text", text }]), "$.items[0].report.blocks[2].text", /r:missing/);
  });

  it("rejects a link at that names no anchor in its target report", () => {
    expectError(makeRequest([{ type: "checklist", title: "Steps", items: [{ text: "A", done: false, link: { to: "child-report", at: "missing" } }] }]),
      "$.items[0].report.blocks[2].items[0].link.at", /Unknown anchor/);
    expectError(makeRequest([{ type: "list", style: "bullets", items: [{ text: "See [x](r:child-report#missing)" }] }]),
      "$.items[0].report.blocks[2].items[0].text", /Unknown anchor/);
  });

  it("checks inline links in checklist text", () => {
    expectError(makeRequest([{ type: "checklist", title: "Steps", items: [{ text: "See [x](r:missing)", done: false }] }]),
      "$.items[0].report.blocks[2].items[0].text", /r:missing/);
  });

  it("rejects a link at that points into a decision item", () => {
    expectError(makeRequest([{ type: "stats", items: [{ label: "A", value: "1", link: { to: "rerun", at: "row-a" } }] }]),
      "$.items[0].report.blocks[2].items[0].link.at");
  });

  it("finds anchors inside sections and columns, and rejects duplicate anchors", () => {
    expectValid(edited((request) => {
      reportOf(request.items[1]!).blocks.push({
        type: "section", id: "deep", title: "Deep",
        blocks: [{ type: "columns", blocks: [{ type: "list", style: "bullets", items: [{ id: "line-b", text: "B" }] }] }],
      });
      reportOf(request.items[0]!).blocks.push({ type: "text", text: "[b](r:child-report#line-b) [d](r:child-report#deep)" });
    }));
    expectError(edited((request) => {
      reportOf(request.items[1]!).blocks.push({ type: "list", style: "bullets", items: [{ id: "row-a", text: "Again" }] });
    }), "$.items[1].report.blocks[2].items[0].id", /Duplicate anchor/);
  });

  it("rejects a cycle in parent", () => {
    const request = edited((request) => {
      delete request.bundle;
      reportOf(request.items[0]!).parent = "child-report";
    });
    expectError(request, "$.items[0].report.parent", /cycle/);
    expectError(request, "$.items[1].report.parent", /cycle/);
  });

  it("rejects a parent that is not a report item", () => {
    expectError(edited((request) => {
      reportOf(request.items[1]!).parent = "rerun";
    }), "$.items[1].report.parent", /report item/);
  });

  it("rejects a bundle report that main cannot reach", () => {
    expectError(edited((request) => {
      delete reportOf(request.items[1]!).parent;
    }), "$.items[1].report", /reachable from bundle\.main/);
  });

  it("rejects bundle.main that is not a report item", () => {
    expectError(edited((request) => {
      (request.bundle as Json).main = "rerun";
    }), "$.bundle.main", /report item/);
  });

  it("rejects a report item with actions or a recommendation", () => {
    const action = { id: "a", kind: "accept", label: "A", outcome: "A" };
    expectError(edited((request) => {
      request.items[0]!.actions = [action, { ...action, id: "b" }];
    }), "$.items[0].actions", /no actions/);
    expectError(edited((request) => {
      request.items[0]!.recommended = "a";
    }), "$.items[0].recommended", /no recommendation/);
    expectError(edited((request) => {
      request.items[0]!.comment = { requiredFor: [] };
    }), "$.items[0].comment");
  });

  it("rejects a decision block naming a report item", () => {
    expectError(makeRequest([{ type: "decision", item: "child-report" }]), "$.items[0].report.blocks[2].item", /decision item/);
  });

  it("rejects a report card naming a decision item", () => {
    expectError(makeRequest([{ type: "report", to: "rerun" }]), "$.items[0].report.blocks[2].to", /report item/);
  });

  it("rejects a non-http(s) url", () => {
    expectError(makeRequest([{ type: "checklist", title: "A", items: [{ text: "A", done: true, link: { url: "ftp://example.test/a" } }] }]),
      "$.items[0].report.blocks[2].items[0].link.url");
    expectError(makeRequest([{ type: "list", style: "bullets", items: [{ text: "Plain", link: { url: "javascript:alert(1)" } }] }]),
      "$.items[0].report.blocks[2].items[0].link.url");
  });

  it("rejects a link with both to and url, or with neither", () => {
    expectError(makeRequest([{ type: "checklist", title: "A", items: [{ text: "A", done: true, link: { to: "rerun", url } }] }]),
      "$.items[0].report.blocks[2].items[0].link.url");
    expectError(makeRequest([{ type: "checklist", title: "A", items: [{ text: "A", done: true, link: { at: "row-a" } }] }]),
      "$.items[0].report.blocks[2].items[0].link.at");
  });

  it("reads only the three inline link forms and leaves other brackets as text", () => {
    expect(inlineReportLinks("[a](r:x) [b](r:x#y) [c](https://example.test/c) [d](mailto:d@example.test) [e]")).toEqual([
      { to: "x" }, { to: "x", at: "y" }, { url: "https://example.test/c" },
    ]);
    expectValid(makeRequest([{ type: "text", text: "Not a link: [d](mailto:d@example.test)" }]));
  });

  it("keeps one level of balanced parentheses in an inline URL", () => {
    expect(inlineReportLinks("[page](https://example.test/wiki/Foo_(bar)) after")).toEqual([
      { url: "https://example.test/wiki/Foo_(bar)" },
    ]);
  });

  it("keeps brackets inside a target and checks it", () => {
    expect(inlineReportLinks("[r](http://[::1]:8080/report) [x](r:routes/[id]) [y](r:a(b)c#d)")).toEqual([
      { url: "http://[::1]:8080/report" }, { to: "routes/[id]" }, { to: "a(b)c", at: "d" },
    ]);
    expectError(makeRequest([{ type: "text", text: "[x](r:routes/[id])" }]), "$.items[0].report.blocks[2].text", /routes\/\[id\]/);
  });

  it("keeps a link-shaped substring inside a balanced target", () => {
    expect(inlineReportLinks("[draft](r:old[go](r:missing)) [next](r:child-report)")).toEqual([
      { to: "old[go](r:missing)" }, { to: "child-report" },
    ]);
  });

  it.each([
    ["nested unclosed targets", "[a](".repeat(100_000) + "(".repeat(500_000)],
    ["unmatched brackets", "[".repeat(1_000_000)],
    ["unclosed links", "[a](".repeat(250_000)],
    ["unclosed targets", "[a](r:x".repeat(150_000)],
  ])("scans %s in linear time", (_, value) => {
    // A quadratic scan takes minutes on these inputs; the bound leaves room for a slow or preempted runner.
    const started = performance.now();
    expect(inlineReportLinks(value)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(4_000);
  }, 20_000);

  it("recovers a link from many nested unclosed targets in linear time", () => {
    const value = "[draft](r:old".repeat(100_000) + "[go](r:child-report) note";
    const started = performance.now();
    expect(inlineReportLinks(value)).toEqual([{ to: "child-report" }]);
    expect(performance.now() - started).toBeLessThan(4_000);
  }, 20_000);

  it("rejects a fromReport that names no report item", () => {
    expectError(edited((request) => {
      request.items[2]!.fromReport = "rerun";
    }), "$.items[2].fromReport");
  });

  it("checks chart, table and graph shapes", () => {
    expectError(makeRequest([{ type: "chart", kind: "line", title: "L", x: ["a", "b"], series: [{ label: "A", values: [1] }] }]),
      "$.items[0].report.blocks[2].series[0].values");
    expectError(makeRequest([{ type: "chart", kind: "graph", title: "G", nodes: [{ id: "n", label: "N" }], edges: [{ from: "n", to: "x" }] }]),
      "$.items[0].report.blocks[2].edges[0].to");
    expectError(makeRequest([{ type: "table", title: "T", columns: [{ label: "A" }], rows: [{ cells: ["a", "b"] }] }]),
      "$.items[0].report.blocks[2].rows[0].cells");
    expectError(makeRequest([{ type: "chart", kind: "timeline", title: "T", from: "6:00", to: "18:00", rows: [] }]),
      "$.items[0].report.blocks[2].from");
  });

  const stacked = (max: number, ...values: number[][]): Json => ({
    kind: "stacked", max, categories: values[0]!.map((_, index) => `Day ${index + 1}`), series: values.map((list, index) => ({ label: `S${index + 1}`, values: list })),
  });
  const chartRequest = (chart: Json): Json => makeRequest([{ type: "chart", title: "Chart", ...chart }]);
  const slice = { label: "A", value: 1 };
  const row = { label: "A", values: [1] };

  it.each<[string, Json, string, RegExp]>([
    ["a bar above max", { kind: "bar", max: 10, series: [slice, { label: "B", value: 10.5 }] }, "series[1].value", /above max/],
    ["a previous bar above max", { kind: "bar", max: 10, series: [{ ...slice, prev: 11 }] }, "series[0].prev", /above max/],
    ["a line value above max", { kind: "line", max: 10, x: ["a", "b"], series: [{ label: "A", values: [1, 11] }] }, "series[0].values[1]", /above max/],
    ["an area value above max", { kind: "area", max: 10, x: ["a"], series: [row, { label: "B", values: [11] }] }, "series[1].values[0]", /above max/],
    ["a combined value above max", { kind: "combined", max: 10, x: ["a"], series: [{ label: "A", as: "bar", values: [11] }] }, "series[0].values[0]", /above max/],
    ["one stacked part above max", stacked(10, [11], [1]), "series[0].values[0]", /above max/],
    ["a stacked sum above max", stacked(10, [1, 6], [2, 5], [3, 1]), "series[1].values[1]", /add up to more than max/],
    ["a stacked sum above max that a negative part would hide", stacked(10, [6], [-5], [5]), "series[2].values[0]", /add up to more than max/],
    ["a stacked sum just beyond the rounding error", stacked(1, [0.5], [0.50000001]), "series[1].values[0]", /add up to more than max/],
    ["a stacked sum one whole unit over a large max", stacked(1_000_000_000, [1_000_000_000], [1]), "series[1].values[0]", /add up to more than max/],
    ["a stacked sum too large for a number", stacked(Number.MAX_VALUE, [Number.MAX_VALUE], [Number.MAX_VALUE]), "series[1].values[0]", /add up to more than max/],
    ["a max of 0", { kind: "bar", max: 0, series: [] }, "max", /above 0/],
    ["a negative max", { kind: "line", max: -1, x: [], series: [] }, "max", /above 0/],
    ["a negative pie slice", { kind: "pie", series: [slice, { label: "B", value: -1 }] }, "series[1].value", /0 or more/],
    ["a negative donut slice", { kind: "donut", series: [{ label: "A", value: -0.1 }] }, "series[0].value", /0 or more/],
    ["an area with fewer values than x", { kind: "area", x: ["a", "b"], series: [row] }, "series[0].values", /one value per entry of x/],
    ["a combined chart with more values than x", { kind: "combined", x: [], series: [{ ...row, as: "line" }] }, "series[0].values", /one value per entry of x/],
    ["a combined series without as", { kind: "combined", x: ["a"], series: [row] }, "series[0].as", /./],
    ["a combined series drawn as a pie", { kind: "combined", x: ["a"], series: [{ ...row, as: "pie" }] }, "series[0].as", /./],
    ["a point without y", { kind: "scatter", series: [{ label: "A", points: [{ x: 1 }] }] }, "series[0].points[0].y", /./],
    ["a blank point label", { kind: "scatter", series: [{ label: "A", points: [{ x: 1, y: 1, label: " " }] }] }, "series[0].points[0].label", /non-blank/],
    ["library settings", { kind: "area", x: [], series: [], options: {} }, "options", /Unknown field/],
    ["max on a pie", { kind: "pie", max: 10, series: [] }, "max", /Unknown field/],
    ["max on a donut", { kind: "donut", max: 10, series: [] }, "max", /Unknown field/],
    ["max on a scatter chart", { kind: "scatter", max: 10, series: [] }, "max", /Unknown field/],
    ["unit on a scatter chart", { kind: "scatter", unit: "h", series: [] }, "unit", /Unknown field/],
    ["prev on a slice", { kind: "pie", series: [{ ...slice, prev: 1 }] }, "series[0].prev", /Unknown field/],
    ["an unknown field on a point", { kind: "scatter", series: [{ label: "A", points: [{ x: 1, y: 1, size: 3 }] }] }, "series[0].points[0].size", /Unknown field/],
    ["a link on a line series", { kind: "line", x: ["a"], series: [{ ...row, link }] }, "series[0].link", /Unknown field/],
    ["a link on a stacked series", { kind: "stacked", categories: ["a"], series: [{ ...row, link }] }, "series[0].link", /Unknown field/],
    ["a link on an area series", { kind: "area", x: ["a"], series: [{ ...row, link }] }, "series[0].link", /Unknown field/],
    ["a link on a combined series", { kind: "combined", x: ["a"], series: [{ ...row, as: "bar", link }] }, "series[0].link", /Unknown field/],
    ["a link on a scatter series", { kind: "scatter", series: [{ label: "A", points: [], link }] }, "series[0].link", /Unknown field/],
  ])("rejects %s", (_, chart, path, message) => {
    expectError(chartRequest(chart), `$.items[0].report.blocks[2].${path}`, message);
  });

  it.each<[string, Json]>([
    ["values and previous values at max", { kind: "bar", max: 10, series: [{ label: "A", value: 10, prev: 10 }, { label: "B", value: -20 }] }],
    ["a stacked sum at max", stacked(10, [4], [6])],
    ["a stacked sum above max by a rounding error", stacked(0.3, [0.1], [0.2])],
    ["a stacked sum at max within a few rounding steps", stacked(31.9, [0.6], [22.1], [0.8], [8.4])],
    ["a stacked sum at max after many decimal parts", stacked(6, ...Array.from({ length: 30 }, () => [0.2]))],
    ["stacked parts below 0 next to a full column", stacked(10, [-5], [10], [-5])],
    ["charts without values", { kind: "combined", max: 10, x: [], series: [] }],
  ])("accepts %s", (_, chart) => {
    expectValid(chartRequest(chart));
  });

  it("names every value above max, and a full column once", () => {
    const { errors } = validateReviewRequest(chartRequest(stacked(10, [11, 6, 1], [12, 5, 1], [1, 1, 1])));
    expect(errors.map((error) => error.split(": ", 1)[0])).toEqual([
      "$.items[0].report.blocks[2].series[0].values[0]",
      "$.items[0].report.blocks[2].series[1].values[0]",
      "$.items[0].report.blocks[2].series[1].values[1]",
    ]);
  });

  const linkedCharts: [string, string, (chartLink: Json) => Json][] = [
    ["bar", "series[0]", (chartLink) => ({ kind: "bar", series: [{ ...slice, link: chartLink }] })],
    ["pie", "series[1]", (chartLink) => ({ kind: "pie", series: [slice, { ...slice, link: chartLink }] })],
    ["donut", "series[0]", (chartLink) => ({ kind: "donut", series: [{ ...slice, link: chartLink }] })],
    ["scatter", "series[1].points[1]", (chartLink) => ({
      kind: "scatter",
      series: [{ label: "A", points: [] }, { label: "B", points: [{ x: 1, y: 1 }, { x: 2, y: 2, link: chartLink }] }],
    })],
  ];

  it.each(linkedCharts)("checks and lists the links of a %s chart", (_, path, chart) => {
    const at = `$.items[0].report.blocks[2].${path}.link`;
    expectError(chartRequest(chart({ to: "missing" })), `${at}.to`, /Unknown link target/);
    expectError(chartRequest(chart({ to: "child-report", at: "missing" })), `${at}.at`, /Unknown anchor/);
    expectError(chartRequest(chart({ url: "javascript:alert(1)" })), `${at}.url`);
    expectError(chartRequest(chart({ to: "child-report", url })), `${at}.url`, /not both/);
    for (const chartLink of [{ to: "rerun" }, link, { url }]) {
      const result = validateReviewRequest(chartRequest(chart(chartLink)));
      if (!result.valid) throw new Error(result.errors.join("\n"));
      const item = result.request.items[0]!;
      if (item.type !== "report") throw new Error("Expected a report item");
      expect(reportLinks(item.report)).toContainEqual(chartLink);
    }
  });

  it("allows sections and columns four deep and rejects a fifth level", () => {
    const nest = (depth: number): ReportBlock => depth === 0
      ? { type: "text", text: "Leaf" }
      : depth % 2 ? { type: "section", id: `s${depth}`, title: "S", blocks: [nest(depth - 1)] } : { type: "columns", blocks: [nest(depth - 1)] };
    expectValid(makeRequest([nest(4)]));
    expectError(makeRequest([nest(5)]), "$.items[0].report.blocks[2].blocks[0].blocks[0].blocks[0].blocks[0]", /at most 4 deep/);
  });

  it("names the too-deep block even when the request is too deep to serialize", () => {
    let block: Json = { type: "text", text: "Leaf" };
    for (let depth = 0; depth < 20_000; depth += 1) block = { type: "columns", blocks: [block] };
    const result = validateReviewRequest(makeRequest([block]));
    expect(result.errors).toEqual(["$.items[0].report.blocks[2].blocks[0].blocks[0].blocks[0].blocks[0]: Sections and columns nest at most 4 deep"]);
  });

  it("finds a too-deep block among wide sibling blocks", () => {
    let deep: ReportBlock = { type: "text", text: "Leaf" };
    for (let depth = 0; depth < 5; depth += 1) deep = { type: "columns", blocks: [deep] };
    const sibling = { type: "columns", blocks: [] };
    const request = makeRequest([sibling, deep, ...Array.from({ length: 10_000 }, () => sibling)]);
    expectError(request, "$.items[0].report.blocks[3].blocks[0].blocks[0].blocks[0].blocks[0]", /at most 4 deep/);
  });

  it("counts report items toward the item cap", () => {
    const report = makeRequest().items as Json[];
    expectError(edited((request) => {
      request.items = Array.from({ length: 201 }, (_, index) => ({ ...report[1]!, id: `report-${index}` }));
    }), "$.items", /200 items/);
  });

  it("never lists report items as open, and refuses to decide one", () => {
    const result = validateReviewRequest(makeRequest());
    if (!result.valid) throw new Error(result.errors.join("\n"));
    const request: ReviewRequest = result.request;
    const decisions = createReviewDecisions(request, "a".repeat(64));
    expect(decisions.open).toEqual(["rerun"]);
    expect(decisions.summary).toBe("0 of 1 decided; 1 still open.");
    expect(reduceReviewDecisions(request, decisions, { type: "decide", itemId: "main-report", actionId: "run", decidedAt: at }))
      .toEqual({ ok: false, reason: "unknown-item" });
    const rest = reduceReviewDecisions(request, decisions, { type: "accept-rest", decidedAt: at });
    expect(rest.ok && rest.decisions.decisions.map(({ itemId }) => itemId)).toEqual(["rerun"]);
  });

  it("carries a decision over when the next revision only spells out type decision", () => {
    const result = validateReviewRequest(makeRequest());
    if (!result.valid) throw new Error(result.errors.join("\n"));
    const request = result.request;
    const decided = reduceReviewDecisions(request, createReviewDecisions(request, "a".repeat(64)),
      { type: "decide", itemId: "rerun", actionId: "run", decidedAt: at });
    if (!decided.ok) throw new Error(decided.reason);
    const next = structuredClone(request);
    next.revision = 2;
    next.items[2] = { ...next.items[2]!, type: "decision" } as ReviewRequestItem;
    const carried = reduceReviewDecisions(request, decided.decisions,
      { type: "carry-over", request: next, snapshot: "b".repeat(64) });
    expect(carried).toMatchObject({ ok: true, clearedItemIds: [] });
    expect(carried.ok && carried.decisions.open).toEqual([]);
  });
});

describe("review request JSON Schema", () => {
  const schema = reviewRequestJsonSchema();
  const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);

  it.each(REPORT_BLOCK_TYPES)("accepts the valid request with a %s block", (type) => {
    const request = makeRequest(exampleBlocks[type]);
    expect(validate(request), JSON.stringify(validate.errors)).toBe(true);
  });

  it("rejects an unknown block type and a report item with actions", () => {
    expect(validate(makeRequest([{ type: "poll" }]))).toBe(false);
    expect(validate(edited((request) => {
      request.items[0]!.actions = [];
    }))).toBe(false);
  });

  it.each([
    ["an ordinary URL", url, true],
    ["an uppercase scheme", "HTTPS://example.test/report", true],
    ["leading whitespace", ` ${url}`, false],
    ["trailing whitespace", `${url}\n`, false],
    ["surrounding whitespace", ` ${url} `, false],
    ["a scheme without slashes", "https:example.test", false],
  ])("agrees with the runtime validator on %s", (_, linkUrl, accepted) => {
    const request = makeRequest([{ type: "stats", items: [{ label: "A", value: "1", link: { url: linkUrl } }] }]);
    expect(validate(request), JSON.stringify(validate.errors)).toBe(accepted);
    expect(validateReviewRequest(request).valid).toBe(accepted);
  });

  it.each([
    ["no target", {}],
    ["both to and url", { to: "child-report", url }],
    ["at without to", { at: "row-a" }],
    ["a non-http url", { url: "ftp://example.test/a" }],
  ])("rejects a link with %s", (_, badLink) => {
    const request = makeRequest([{ type: "checklist", title: "A", items: [{ text: "A", done: true, link: badLink }] }]);
    expect(validate(request)).toBe(false);
    expect(validateReviewRequest(request).valid).toBe(false);
  });

  it.each<[string, Json]>([
    ["max of 0", { kind: "bar", max: 0, series: [] }],
    ["negative slice", { kind: "pie", series: [{ label: "A", value: -1 }] }],
    ["chart setting outside the format", { kind: "area", x: [], series: [], options: {} }],
    ["link on an area series", { kind: "area", x: ["a"], series: [{ label: "A", values: [1], link }] }],
    ["unknown chart kind", { kind: "radar", series: [] }],
  ])("rejects a %s", (_, chart) => {
    expect(validate(makeRequest([{ type: "chart", title: "Chart", ...chart }]))).toBe(false);
  });

  it("lists every block type", () => {
    const constants = new Set<string>();
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(visit);
      else if (node && typeof node === "object") {
        const record = node as Json;
        const type = (record.properties as Json | undefined)?.type as Json | undefined;
        if (typeof type?.const === "string") constants.add(type.const);
        Object.values(record).forEach(visit);
      }
    };
    visit(schema);
    expect([...constants]).toEqual(expect.arrayContaining([...REPORT_BLOCK_TYPES]));
  });

  it("returns a fresh copy each call", () => {
    (reviewRequestJsonSchema() as Json).title = "changed";
    expect(reviewRequestJsonSchema()).not.toHaveProperty("title", "changed");
  });
});
