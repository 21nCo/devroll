import { JSDOM } from "jsdom";
import { reviewDecisionsSchema, validateReviewRequest, type ReportBlock, type ReviewDecisions, type ReviewReportItem, type ReviewRequest } from "diffpanel";
import { describe, expect, it } from "vitest";
import chartKinds from "../../../examples/reports/chart-kinds.json";
import monday from "../../../examples/reports/monday-bundle.json";
import mondayDecisions from "../../../examples/reports/monday-decisions.json";
import vite from "../../../examples/reports/vite-week.json";
import { hasData } from "../reports/blocks/chart/model";
import { isDrawnChart, type DrawnChart } from "../reports/blocks/chart/spec";
import { matchesFilter, sortRows, type TableBlock } from "../reports/blocks/table/model";
import { isReportItem } from "../reports/model";
import { dark, light, type TokenMap } from "../theme/tokens";
import { followSystemScheme, SCRIPT } from "./assets";
import { exportFiles, exportScope, linkedElsewhere, type ExportInput } from "./model";
import { renderExport } from "./render";

// Synthetic data only: the repository is public.
const EXPORTED_AT = "2026-12-20T09:21:00Z";
const OPEN_SNAPSHOT = "0".repeat(64);

function requestOf(json: unknown): ReviewRequest {
  const result = validateReviewRequest(json);
  if (!result.valid) throw new Error(JSON.stringify(result.errors));
  return result.request;
}

const MONDAY = requestOf(monday);
const MONDAY_DECISIONS = reviewDecisionsSchema.parse(mondayDecisions);
const VITE = requestOf(vite);
const undecided = (reviewId: string): ReviewDecisions => ({ schema: "diffpanel.decisions/1", reviewId, revision: 1, snapshot: OPEN_SNAPSHOT, state: "open", submittedAt: null, decisions: [], open: [], stale: [], summary: "No decisions." });
const VITE_DECISIONS = undecided(VITE.reviewId);
const CHART_KINDS = requestOf(chartKinds);

const EXAMPLES: [string, Omit<ExportInput, "exportedAt">][] = [
  ["the Monday bundle", { request: MONDAY, decisions: MONDAY_DECISIONS }],
  ["one Monday report", { request: MONDAY, decisions: MONDAY_DECISIONS, reportId: "build-health" }],
  ["the Vite week report", { request: VITE, decisions: VITE_DECISIONS }],
  ["the report with every chart kind", { request: CHART_KINDS, decisions: undecided(CHART_KINDS.reviewId) }],
];

const SIZE_BUDGET = 300 * 1024;

function open(html: string, hash = "") {
  return new JSDOM(html, {
    url: `file:///export.html${hash}`,
    runScripts: "dangerously",
    // jsdom does not lay pages out, so it has no scrolling.
    beforeParse(window) {
      window.Element.prototype.scrollIntoView = () => {};
    },
  }).window;
}

const tick = (window: Window) => new Promise((resolve) => window.setTimeout(resolve, 10));

/** Every http(s) URL the request writes, as the page would write it. */
function outgoingUrls(request: ReviewRequest): Set<string> {
  const urls = new Set<string>();
  for (const [url] of JSON.stringify(request).matchAll(/https?:\/\/[^\s"\\)]+/g)) urls.add(new URL(url).href);
  return urls;
}

/** The charts of a report that ChartFn draws. One without data only says so. */
function drawnCharts(request: ReviewRequest, reportId?: string): DrawnChart[] {
  const found: DrawnChart[] = [];
  const walk = (blocks: readonly ReportBlock[]) => {
    for (const block of blocks) {
      if (block.type === "chart" && isDrawnChart(block) && hasData(block)) found.push(block);
      if (block.type === "section" || block.type === "columns") walk(block.blocks);
    }
  };
  for (const item of request.items) if (isReportItem(item) && (reportId === undefined || item.id === reportId)) walk(item.report.blocks);
  return found;
}

function table(request: ReviewRequest, reportId: string, id: string): TableBlock {
  const found: TableBlock[] = [];
  const walk = (blocks: readonly ReportBlock[]) => {
    for (const block of blocks) {
      if (block.type === "table" && block.id === id) found.push(block);
      if (block.type === "section" || block.type === "columns") walk(block.blocks);
    }
  };
  walk((request.items.find((item) => item.id === reportId) as ReviewReportItem).report.blocks);
  return found[0]!;
}

const rowIds = (window: Window, section: string) =>
  [...window.document.querySelectorAll<HTMLTableRowElement>(`#${section} tbody tr[id]`)].map((row) => row.id);

describe.each(EXAMPLES)("the export of %s", (_name, input) => {
  const result = renderExport({ ...input, exportedAt: EXPORTED_AT });
  const { document } = open(result.html).window;

  it("stays under the size budget", () => {
    // Styles carry source maps only while testing; a built export has none.
    expect(Buffer.byteLength(result.html.replace(/\/\*# sourceMappingURL=[^*]*\*\//g, ""))).toBeLessThan(SIZE_BUDGET);
  });

  it("references no external resource", () => {
    const allowed = outgoingUrls(input.request);
    expect(document.querySelectorAll("link, img, iframe, object, embed, video, audio, source, form, base, meta[http-equiv]").length).toBe(0);
    let outgoing = 0;
    for (const element of document.querySelectorAll("*")) {
      for (const name of ["src", "href", "action", "formaction", "poster", "srcset", "data", "xlink:href", "cite", "background", "ping"]) {
        const value = element.getAttribute(name);
        if (value === null || value.startsWith("#") || value.startsWith("data:")) continue;
        // Only the report's own outgoing links, which the page makes no request for until they are followed.
        expect(element.localName === "a" && name === "href" && allowed.has(value), `${element.tagName} ${name}=${value}`).toBe(true);
        expect(element.getAttribute("rel")).toBe("noopener noreferrer");
        expect(element.getAttribute("target")).toBe("_blank");
        outgoing += 1;
      }
    }
    if (input.reportId === undefined) expect(outgoing).toBeGreaterThan(0);
    const css = [...document.querySelectorAll("style")].map((style) => style.textContent).join("\n");
    expect(css).not.toMatch(/@import/);
    for (const [, target] of css.matchAll(/url\(\s*['"]?([^)'"]*)/g)) expect(target!.startsWith("data:") || target!.startsWith("#"), target).toBe(true);
    const scripts = [...document.querySelectorAll("script")];
    expect(scripts.length).toBe(1);
    expect(scripts[0]!.hasAttribute("src")).toBe(false);
    expect(scripts[0]!.textContent).toBe(SCRIPT);
    expect(scripts[0]!.textContent).not.toMatch(/fetch|XMLHttpRequest|WebSocket|sendBeacon|eval\(|Function\(|import\(/);
  });

  it("holds the finished pictures of every chart, three of a pie and two of the others, and no chart code", () => {
    const figures = [...document.querySelectorAll("figure[data-chart]")].filter((figure) => figure.querySelector(".picture"));
    expect(figures.map((figure) => figure.getAttribute("data-chart")).sort()).toEqual(drawnCharts(input.request, input.reportId).map((chart) => chart.kind).sort());
    for (const figure of figures) {
      const sizes = ["pie", "donut"].includes(figure.getAttribute("data-chart")!) ? ["middle", "narrow", "wide"] : ["narrow", "wide"];
      expect([...figure.querySelectorAll(".picture")].map((picture) => ["middle", "narrow", "wide"].filter((name) => picture.classList.contains(name)).join(" ")).sort()).toEqual(sizes);
      expect(figure.querySelectorAll(".picture > svg")).toHaveLength(sizes.length);
      expect(figure.querySelectorAll(".picture > svg :is(style, script, image, foreignObject)")).toHaveLength(0);
    }
    expect(result.html).not.toMatch(/echarts|zrender|chartfn/i);
  });

  it("has the same bytes when it is made again", () => {
    renderExport({ request: CHART_KINDS, decisions: undecided(CHART_KINDS.reviewId), exportedAt: EXPORTED_AT });
    expect(renderExport({ ...input, exportedAt: EXPORTED_AT }).html === result.html).toBe(true);
  });

  it("gives every in-page anchor a target", () => {
    const hrefs = [...document.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')].map((link) => link.getAttribute("href")!);
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) expect(document.getElementById(decodeURIComponent(href.slice(1))), href).not.toBeNull();
    const ids = [...document.querySelectorAll("[id]")].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("writes the source beside the page: the request, the decisions and the receipts", () => {
    const source = JSON.parse(result.json) as Record<string, unknown>;
    expect(source.schema).toBe("diffpanel.export/1");
    expect(source.exportedAt).toBe(EXPORTED_AT);
    expect(source.scope).toMatchObject(input.reportId === undefined ? { kind: "review" } : { kind: "report", itemId: input.reportId });
    if (input.reportId === undefined) {
      expect(source.request).toEqual(JSON.parse(JSON.stringify(input.request)));
      expect(source.decisions).toEqual(JSON.parse(JSON.stringify(input.decisions)));
    }
    expect(result.json.endsWith("\n")).toBe(true);
    expect(document.body.textContent).toContain(result.files.json);
  });
});

describe("the Monday bundle", () => {
  const result = renderExport({ request: MONDAY, decisions: MONDAY_DECISIONS, exportedAt: EXPORTED_AT });
  const { document } = open(result.html).window;

  it("holds every report with its blocks, then the decisions at export time", () => {
    const reports = MONDAY.items.filter(isReportItem).map((item) => item.id);
    expect([...document.querySelectorAll("article.report")].map((article) => article.getAttribute("data-report"))).toEqual(reports);
    expect(document.querySelector('[aria-label="Report cards"]')).not.toBeNull();
    const order = [...document.querySelectorAll("main > *")].map((element) => element.matches("header") ? "header" : element.getAttribute("aria-label") ?? "reports");
    expect(order.at(-1)).toBe("Decisions");
    expect(document.querySelector('[data-decision="retry-nightly"] [data-status]')!.textContent).toMatch(/^\s*Decided: Retry once\./);
    for (const id of MONDAY.items.filter((item) => !isReportItem(item)).map((item) => item.id)) {
      expect(document.getElementById(`r-${id}`), id).not.toBeNull();
    }
    expect(document.querySelector("[data-summary]")!.textContent).toContain(MONDAY_DECISIONS.summary);
    // The pulse report's own decision blocks are read-only summaries that link to the decision below.
    expect(document.querySelectorAll('[data-block="decision"] button, [data-block="decision"] input, [data-block="decision"] textarea').length).toBe(0);
    expect(document.querySelectorAll("[data-placeholder]").length).toBe(0);
  });

  it("keeps the app's breadcrumbs and the receipts", () => {
    const crumbs = document.querySelector('[data-report="flaky-tests"] nav[aria-label="Breadcrumb"]')!;
    expect([...crumbs.querySelectorAll("a, [aria-current]")].map((entry) => entry.textContent)).toEqual(["Monday review", "Weekly pulse", "Build health", "Flaky tests"]);
    expect(document.querySelectorAll("[data-receipt]").length).toBe((MONDAY_DECISIONS.reports ?? []).filter((r) => r.readAt || r.acknowledgedAt || r.decisionAsked.length).length);
    expect(document.querySelectorAll("button:not([data-sort-col]), input:not([data-filter])").length).toBe(0);
  });

  it("keeps the report cards plain: no summary line and no open-decision count", () => {
    const undecided: ReviewDecisions = { ...MONDAY_DECISIONS, decisions: [], open: MONDAY.items.filter((item) => !isReportItem(item)).map(({ id }) => id) };
    const page = open(renderExport({ request: MONDAY, decisions: undecided, exportedAt: EXPORTED_AT }).html).window.document;
    const cards = page.querySelector('[aria-label="Report cards"]')!;
    expect(cards.querySelectorAll("a")).toHaveLength(MONDAY.items.filter(isReportItem).length);
    expect(page.querySelectorAll("button:not([data-sort-col])")).toHaveLength(0);
    expect(cards.textContent).not.toMatch(/nothing to decide here|\d decisions?/);
  });
});

describe("one report", () => {
  const result = renderExport({ request: MONDAY, decisions: MONDAY_DECISIONS, reportId: "build-health", exportedAt: EXPORTED_AT });
  const { document } = open(result.html).window;

  it("holds that report alone and lists the items it links to without including them", () => {
    expect([...document.querySelectorAll("article.report")].map((article) => article.getAttribute("data-report"))).toEqual(["build-health"]);
    expect(document.querySelector('[aria-label="Report cards"]')).toBeNull();
    expect(document.querySelector('[aria-label="Decisions"]')).toBeNull();
    const listed = [...document.querySelectorAll("[data-elsewhere] li")].map((entry) => entry.textContent);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed).toContain("Flaky tests");
    expect(listed).not.toContain("Build health");
    // A link into an item the file does not hold is text, never a dead anchor.
    expect(document.querySelector("#r-flaky-tests")).toBeNull();
    expect(document.querySelector('a[href^="#r-flaky-tests"]')).toBeNull();
    expect(document.querySelector('[data-report="build-health"] nav[aria-label="Breadcrumb"]')).toBeNull();
  });

  it("lists exactly the items its links name", () => {
    const scope = exportScope({ request: MONDAY, reportId: "build-health" });
    const item = scope.reports[0]!;
    const named = new Set([...JSON.stringify(item.report).matchAll(/r:([a-z0-9-]+)|"(?:to|item)":"([a-z0-9-]+)"/g)].map((match) => match[1] ?? match[2]!));
    named.delete("build-health");
    expect(new Set(linkedElsewhere(item, scope))).toEqual(named);
  });

  it("names its files after the review and the report", () => {
    expect(result.files).toEqual({ html: "example-monday-2026-01-05-build-health.html", json: "example-monday-2026-01-05-build-health.json" });
    expect(exportFiles({ request: { ...MONDAY, reviewId: "../Odd id/é.v1" } })).toEqual({ html: "Odd-id-.v1.html", json: "Odd-id-.v1.json" });
    expect(exportFiles({ request: { ...MONDAY, reviewId: "///" } }).html).toBe("review.html");
  });

  it("refuses an item that is not a report of the review", () => {
    expect(() => renderExport({ request: MONDAY, decisions: MONDAY_DECISIONS, reportId: "retry-nightly", exportedAt: EXPORTED_AT })).toThrow(/no such report/);
    expect(() => renderExport({ request: MONDAY, decisions: MONDAY_DECISIONS, reportId: "missing", exportedAt: EXPORTED_AT })).toThrow(/no such report/);
  });
});

describe("text from a request", () => {
  const HOSTILE = `<img src=x onerror="alert(1)"><script>alert("x")</script>`;
  const hostile = requestOf({
    schema: "diffpanel.review/1", reviewId: "sample-hostile", revision: 1, title: `Review ${HOSTILE}`, ask: `Read ${HOSTILE}`,
    requestedBy: { agent: `agent ${HOSTILE}` }, createdAt: "2026-12-16T09:30:00.000Z",
    groups: [{ id: "decide", title: `Group ${HOSTILE}` }],
    items: [
      {
        id: "weekly", type: "report", title: `Report ${HOSTILE}`, summary: "A synthetic report.",
        report: {
          source: `source ${HOSTILE}`, run: { at: "2026-12-14T08:00:00Z", status: "partial", note: `note ${HOSTILE}` },
          blocks: [
            { type: "text", text: `Plain ${HOSTILE} and [a link](https://example.com/x?a=1&b=<2>).` },
            { type: "stats", items: [{ label: HOSTILE, value: HOSTILE }] },
            { type: "table", title: HOSTILE, filter: true, columns: [{ label: HOSTILE, sort: "text" }], rows: [{ id: "row", cells: [HOSTILE] }] },
            { type: "section", id: "more", title: HOSTILE, collapsed: true, blocks: [{ type: "list", style: "bullets", items: [{ text: HOSTILE }] }] },
            { type: "decision", item: "choose" },
          ],
        },
      },
      {
        id: "choose", group: "decide", title: `Decision ${HOSTILE}`, summary: `Summary ${HOSTILE}`, fromReport: "weekly",
        actions: [{ id: "yes", kind: "accept", label: `Yes ${HOSTILE}`, outcome: `Outcome ${HOSTILE}` }, { id: "no", kind: "reject", label: "No", outcome: "Nothing changes." }],
        recommended: "yes", recommendationReason: `Reason ${HOSTILE}`, comment: { requiredFor: [] }, basis: [],
        related: [{ label: `Source ${HOSTILE}`, url: "https://example.com/source" }],
      },
    ],
  });
  const decisions: ReviewDecisions = {
    schema: "diffpanel.decisions/1", reviewId: "sample-hostile", revision: 1, snapshot: OPEN_SNAPSHOT, state: "open", submittedAt: null,
    decisions: [{ itemId: "choose", actionId: "yes", kind: "accept", label: `Yes ${HOSTILE}`, outcome: `Outcome ${HOSTILE}`, comment: `Comment ${HOSTILE}`, decidedAt: "2026-12-16T10:00:00Z", via: "item", basis: "current" }],
    open: [], stale: [], summary: `Summary ${HOSTILE}`,
  };
  const result = renderExport({ request: hostile, decisions, exportedAt: EXPORTED_AT });
  const { document } = open(result.html).window;

  it("is escaped wherever it appears, and the page keeps its one script", () => {
    expect(result.html).not.toContain("<img src=x");
    expect(result.html).not.toContain('<script>alert("x")');
    expect(document.querySelectorAll("img, [onerror]").length).toBe(0);
    expect(document.querySelectorAll("script").length).toBe(1);
    expect(document.title).toBe(`Review ${HOSTILE}`);
    for (const selector of ["h1", ".ask", '[data-block="text"]', '[data-block="stats"]', '[data-block="table"] th', '[data-block="table"] td', '[data-block="section"] summary', '[data-block="list"]', "[data-status]", "[data-comment]", "[data-summary]", ".run-note", ".source"]) {
      expect(document.querySelector(selector)!.textContent, selector).toContain(HOSTILE);
    }
  });

  it("keeps an outgoing link's address inside its attribute", () => {
    const link = document.querySelector<HTMLAnchorElement>('[data-block="text"] a')!;
    expect(link.getAttribute("href")).toBe("https://example.com/x?a=1&b=%3C2%3E");
    expect(link.textContent).toBe("a link");
  });
});

describe("the inline script", () => {
  const html = renderExport({ request: VITE, decisions: VITE_DECISIONS, exportedAt: EXPORTED_AT }).html;
  const merged = table(VITE, "vite-week", "merged");
  const expectedIds = (sort: Parameters<typeof sortRows>[1]) => sortRows(merged, sort).map((row) => `r-vite-week--${row.id}`);

  it("sorts a table as the app does: numbers high first, then back and forth, text A to Z, ties kept", async () => {
    const window = open(html);
    const click = (column: number) => window.document.querySelector<HTMLButtonElement>(`#r-vite-week--merged [data-sort-col="${column}"]`)!.click();
    expect(rowIds(window, "r-vite-week--merged")).toEqual(expectedIds(undefined));
    click(2);
    expect(rowIds(window, "r-vite-week--merged")).toEqual(expectedIds({ column: 2, dir: "desc" }));
    click(2);
    expect(rowIds(window, "r-vite-week--merged")).toEqual(expectedIds({ column: 2, dir: "asc" }));
    click(1);
    expect(rowIds(window, "r-vite-week--merged")).toEqual(expectedIds({ column: 1, dir: "asc" }));
    const headers = [...window.document.querySelectorAll("#r-vite-week--merged th")];
    expect(headers.map((header) => header.getAttribute("aria-sort"))).toEqual([null, "ascending", null, null]);
    expect(headers.map((header) => header.querySelector(".arr")?.textContent)).toEqual(["\u2195", "\u2191", "\u2195", "\u2195"]);
    click(1);
    expect(rowIds(window, "r-vite-week--merged")).toEqual(expectedIds({ column: 1, dir: "desc" }));
  });

  it("filters a table as the app does and says how many rows remain", () => {
    const window = open(html);
    const input = window.document.querySelector<HTMLInputElement>("#r-vite-week--merged [data-filter]")!;
    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new window.Event("input"));
    };
    const hidden = () => [...window.document.querySelectorAll<HTMLTableRowElement>("#r-vite-week--merged tbody tr[id]")].filter((row) => row.hidden).map((row) => row.id);
    const count = () => window.document.querySelector("#r-vite-week--merged [data-count]")!.textContent;
    type("CSS");
    expect(hidden()).toEqual(merged.rows.filter((row) => !matchesFilter(row, "CSS")).map((row) => `r-vite-week--${row.id}`));
    expect(hidden().length).toBeGreaterThan(0);
    expect(count()).toBe(`${merged.rows.length - hidden().length} of ${merged.rows.length} rows`);
    type("no such row");
    expect(window.document.querySelector("#r-vite-week--merged [data-empty]")!.textContent).toBe("No rows match \u201cno such row\u201d.");
    expect(hidden().length).toBe(merged.rows.length);
    type("");
    expect(hidden()).toEqual([]);
    expect(count()).toBe("");
    expect(window.document.querySelector("#r-vite-week--merged [data-empty]")).toBeNull();
  });

  it("opens the folded section that holds a link's target, on load and on a later link", async () => {
    const mondayHtml = renderExport({ request: MONDAY, decisions: MONDAY_DECISIONS, exportedAt: EXPORTED_AT }).html;
    const closed = open(mondayHtml);
    expect(closed.document.querySelector<HTMLDetailsElement>("#r-worker-review--details")!.open).toBe(false);

    const loaded = open(mondayHtml, "#r-worker-review--slow-run");
    expect(loaded.document.querySelector<HTMLDetailsElement>("#r-worker-review--details")!.open).toBe(true);
    expect(loaded.document.activeElement?.id).toBe("r-worker-review--slow-run");

    closed.location.hash = "#r-worker-review--slow-run";
    await tick(closed);
    expect(closed.document.querySelector<HTMLDetailsElement>("#r-worker-review--details")!.open).toBe(true);
    expect(closed.document.activeElement?.id).toBe("r-worker-review--slow-run");
  });

  it("clears a filter that hides the row a link points to", async () => {
    const window = open(renderExport({ request: MONDAY, decisions: MONDAY_DECISIONS, exportedAt: EXPORTED_AT }).html);
    const section = "#r-weekly-pulse--reports-table";
    const input = window.document.querySelector<HTMLInputElement>(`${section} [data-filter]`)!;
    input.value = "flaky";
    input.dispatchEvent(new window.Event("input"));
    const row = window.document.getElementById("r-weekly-pulse--row-site") as HTMLTableRowElement;
    expect(row.hidden).toBe(true);
    window.document.querySelector<HTMLAnchorElement>('a[href="#r-weekly-pulse--row-site"]')?.click();
    window.location.hash = "#r-weekly-pulse--row-site";
    await tick(window);
    expect(row.hidden).toBe(false);
    expect(input.value).toBe("");
    expect(window.document.activeElement).toBe(row);
  });
});

describe("the inline script's case folding on the server-drawn page", () => {
  // Synthetic words, the same as in case-folding.test.ts, which draws the page with the client build.
  const words = ["STRA\u1e9eE", "Strasse", "Stra\u00dfe", "ΟΔΟΣ"];
  const streets = words.slice(0, 3);
  const request = requestOf({
    schema: "diffpanel.review/1", reviewId: "sample-words", revision: 1, title: "Sample", ask: "Read.", requestedBy: { agent: "sample-agent" },
    createdAt: "2026-12-16T09:30:00.000Z", groups: [],
    items: [{
      id: "words", type: "report", title: "Words", summary: "Synthetic words.",
      report: { source: "sample-routine", blocks: [{ type: "table", id: "list", title: "List", filter: true, columns: [{ label: "Word" }], rows: words.map((word) => ({ cells: [word] })) }] },
    }],
  });
  const decisions: ReviewDecisions = { ...VITE_DECISIONS, reviewId: request.reviewId };
  const { html } = renderExport({ request, decisions, exportedAt: EXPORTED_AT });

  it.each([
    ["STRASSE", streets],
    ["strasse", streets],
    ["stra\u00dfe", streets],
    ["STRA\u1e9eE", streets],
    ["οδος", ["ΟΔΟΣ"]],
    ["σ", ["ΟΔΟΣ"]],
    ["STRASE", []],
  ])("finds the expected words for %s", (query, found) => {
    const window = open(html);
    const input = window.document.querySelector<HTMLInputElement>("[data-filter]")!;
    const visible = () => [...window.document.querySelectorAll<HTMLTableRowElement>("tbody tr:not([hidden]):not([data-empty])")].map((row) => row.cells[0]!.textContent!.trim());
    expect(visible()).toEqual(words);
    input.value = query;
    input.dispatchEvent(new window.Event("input"));
    expect(visible()).toEqual(found);
  });
});

describe("one report's files", () => {
  const input = { request: MONDAY, decisions: MONDAY_DECISIONS, reportId: "weekly-pulse", exportedAt: EXPORTED_AT };
  const result = renderExport(input);
  const { document } = open(result.html).window;

  it("holds nothing of the rest of the review in the source file", () => {
    const source = JSON.parse(result.json) as {
      item: { id: string }; review: Record<string, unknown>; receipt: { itemId: string } | null; request?: unknown;
      scope: { linked: { id: string; title: string }[] }; decisions: { decided: { itemId: string }[]; open: string[]; stale: string[] };
    };
    expect(source.request).toBeUndefined();
    expect(source.item.id).toBe("weekly-pulse");
    expect(Object.keys(source.review)).toEqual(["reviewId", "revision", "title", "ask", "requestedBy", "createdAt"]);
    expect(source.scope.linked.map((entry) => entry.id)).toEqual(expect.arrayContaining(["build-health", "retry-nightly"]));
    expect(source.receipt === null || source.receipt.itemId === "weekly-pulse").toBe(true);
    const shown = ["retry-nightly", "quarantine-test", "trim-sitemap"];
    expect(source.decisions.decided.every((decision) => shown.includes(decision.itemId))).toBe(true);
    expect([...source.decisions.decided.map((d) => d.itemId), ...source.decisions.open].sort()).toEqual([...shown].sort());
    expect(result.json).not.toContain("Run details");
  });

  it("lists the decisions its blocks show, and offers no link to them", () => {
    const listed = [...document.querySelectorAll("[data-elsewhere] li")].map((entry) => entry.textContent);
    expect(listed).toContain(MONDAY.items.find((item) => item.id === "retry-nightly")!.title);
    expect(document.querySelectorAll('[data-block="decision"]').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-block="decision"] .evidence-link')).toBeNull();
    expect(document.querySelector('[data-block="decision"] .evidence-link, .more.xs:not(a)')).toBeNull();
  });

  it("shows no Open label or arrow where a link has no address", () => {
    expect(document.querySelectorAll("span.more").length).toBe(0);
    for (const cell of document.querySelectorAll("td.first")) if (!cell.querySelector("a")) expect(cell.querySelector(".go")).toBeNull();
  });
});

describe("what the file says about links and decisions", () => {
  const base = {
    schema: "diffpanel.review/1", reviewId: "sample-links", revision: 1, title: "Links", ask: "Read.", requestedBy: { agent: "sample-agent" },
    createdAt: "2026-12-16T09:30:00.000Z", groups: [{ id: "decide", title: "Decide" }],
  };
  const decision = {
    id: "choose", group: "decide", title: "Choose", summary: "Pick one.",
    actions: [{ id: "yes", kind: "accept", label: "Yes", outcome: "Done." }, { id: "no", kind: "reject", label: "No", outcome: "Nothing." }],
    recommended: "yes", recommendationReason: "Cheaper.", comment: { requiredFor: [] }, basis: [],
  };
  const noDecisions = (id: string): ReviewDecisions => ({ ...VITE_DECISIONS, reviewId: id });

  it("keeps the open and stale state of the decisions it shows, and the records of no others", () => {
    const request = requestOf({
      ...base,
      items: [
        { id: "main", type: "report", title: "Main", summary: "s", report: { source: "r", blocks: [{ type: "decision", item: "shown" }, { type: "text", text: "See [it](r:other)." }] } },
        { ...decision, id: "shown" }, { ...decision, id: "other" },
      ],
    });
    const source = JSON.parse(renderExport({ request, decisions: { ...noDecisions("sample-links"), open: ["shown", "other"], stale: ["shown", "other"] }, reportId: "main", exportedAt: EXPORTED_AT }).json);
    expect(source.decisions).toEqual({
      decided: [], open: ["shown"], stale: ["shown"],
      items: [{ id: "shown", title: "Choose", summary: "Pick one.", recommended: "yes", recommendedLabel: "Yes", recommendationReason: "Cheaper." }],
    });
    expect(source.scope.linked.map((entry: { id: string }) => entry.id)).toEqual(["shown", "other"]);
  });

  it("leaves a click that opens a new tab to that tab, and writes an ID with a lone surrogate", () => {
    const request = requestOf({
      ...base,
      items: [{ id: "main\ud800", type: "report", title: "Main", summary: "s", report: { source: "r", blocks: [{ type: "text", id: "a", text: "Go to [a](r:main\ud800#a)." }] } }],
    });
    const window = open(renderExport({ request, decisions: noDecisions("sample-links"), exportedAt: EXPORTED_AT }).html);
    const link = window.document.querySelector<HTMLAnchorElement>('[data-block="text"] a')!;
    link.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    expect(window.document.activeElement).toBe(window.document.body);
  });

  it("encodes an ID in a fragment so the script reads it back as itself", async () => {
    const request = requestOf({
      ...base,
      items: [
        { id: "main", type: "report", title: "Main", summary: "s", report: { source: "r", blocks: [{ type: "text", text: "Go to [raw](r:main#metrics%20raw)." }, { type: "section", id: "metrics%20raw", title: "Raw", collapsed: true, blocks: [{ type: "text", text: "Inside." }] }] } },
      ],
    });
    const html = renderExport({ request, decisions: noDecisions("sample-links"), exportedAt: EXPORTED_AT }).html;
    const window = open(html);
    const link = window.document.querySelector<HTMLAnchorElement>('[data-block="text"] a')!;
    expect(link.getAttribute("href")).toBe("#r-main--metrics%2520raw");
    expect(window.document.getElementById("r-main--metrics%20raw")).not.toBeNull();
    link.click();
    expect(window.document.getElementById("r-main--metrics%20raw")!.hasAttribute("open")).toBe(true);
  });

  it("collects the links of a table with more rows than a call takes as arguments", () => {
    const rows = Array.from({ length: 250_000 }, () => ({ cells: [""] }));
    const item: ReviewReportItem = {
      id: "big", type: "report", title: "Big", summary: "s",
      report: { source: "r", blocks: [{ type: "table", title: "Rows", columns: [{ label: "A" }], rows }, { type: "text", text: "See [other](r:other)." }] },
    };
    const request = { ...requestOf({ ...base, items: [] }), items: [item] };
    expect(linkedElsewhere(item, exportScope({ request: { ...request, items: [item] } }))).toEqual(["other"]);
  });

  it("marks a decision whose evidence is stale, decided or not", () => {
    const request = requestOf({
      ...base,
      items: [
        { id: "main", type: "report", title: "Main", summary: "s", report: { source: "r", blocks: [{ type: "decision", item: "choose" }] } },
        decision,
      ],
    });
    const open = renderExport({ request, decisions: { ...noDecisions("sample-links"), stale: ["choose"] }, exportedAt: EXPORTED_AT });
    expect(JSON.parse(open.json).decisions.stale).toEqual(["choose"]);
    const view = (html: string) => new JSDOM(html).window.document;
    expect(view(open.html).querySelector('[data-block="decision"] [data-status]')!.textContent).toContain("evidence is stale");
    expect(view(open.html).querySelector("section.decisions [data-status]")!.textContent).toContain("evidence is stale");
    const decided: ReviewDecisions = {
      ...noDecisions("sample-links"), stale: ["choose"], open: [], summary: "1 of 1",
      decisions: [{ itemId: "choose", actionId: "yes", kind: "accept", label: "Yes", outcome: "Done.", comment: null, decidedAt: "2026-12-16T10:00:00Z", via: "item", basis: "current" }],
    };
    const html = renderExport({ request, decisions: decided, exportedAt: EXPORTED_AT }).html;
    expect(view(html).querySelector('[data-block="decision"] [data-status]')!.textContent).toContain("Evidence is stale now");
  });

  it("filters a row with a link on what the agent wrote, not on the label made up for a blank cell", () => {
    const request = requestOf({
      ...base,
      items: [
        { id: "main", type: "report", title: "Main", summary: "s", report: { source: "r", blocks: [{ type: "table", id: "t", title: "T", filter: true, columns: [{ label: "A" }], rows: [{ id: "blank", cells: [""], link: { to: "main" } }, { id: "named", cells: ["open source"] }] }] } },
      ],
    });
    const window = open(renderExport({ request, decisions: noDecisions("sample-links"), exportedAt: EXPORTED_AT }).html);
    expect(window.document.querySelector("#r-main--blank [data-generated]")!.textContent).toBe("Open");
    const input = window.document.querySelector<HTMLInputElement>("[data-filter]")!;
    input.value = "open";
    input.dispatchEvent(new window.Event("input"));
    const hidden = (id: string) => (window.document.getElementById(id) as HTMLTableRowElement).hidden;
    expect([hidden("r-main--blank"), hidden("r-main--named")]).toEqual([true, false]);
    expect(matchesFilter({ cells: [""], link: { to: "main" } }, "open")).toBe(false);
  });
});

describe("revisioned file names", () => {
  const named = (reviewId: string, revision: number, reportId?: string) => exportFiles({ request: { ...MONDAY, reviewId, revision }, reportId, revisioned: true });

  it("are <review>-r<revision> and <review>-r<revision>-<report>, so two revisions sit side by side", () => {
    expect(named("example-monday", 1)).toEqual({ html: "example-monday-r1.html", json: "example-monday-r1.json" });
    expect(named("example-monday", 12, "build-health")).toEqual({ html: "example-monday-r12-build-health.html", json: "example-monday-r12-build-health.json" });
    expect(named("example-monday", 2).html).not.toBe(named("example-monday", 1).html);
  });

  it("keep the revision when the review ID is long, and tell apart IDs that clean up to the same text", () => {
    const long = `${"a".repeat(100)}`;
    expect(named(long, 7).html).toMatch(/^a{48}~[0-9a-f]{8}-r7\.html$/);
    expect(named(`${long}b`, 7).html).not.toBe(named(`${long}c`, 7).html);
    expect(named("a b", 1).html).not.toBe(named("a-b", 1).html);
    expect(named("Weekly", 1).html).toMatch(/^Weekly~[0-9a-f]{8}-r1\.html$/);
    expect(named("a-b", 1).html).toBe("a-b-r1.html");
    expect(named("../Odd id/é.v1", 3).html).toMatch(/^Odd-id-\.v1~[0-9a-f]{8}-r3\.html$/);
    expect(named("///", 1).html).toMatch(/^review~[0-9a-f]{8}-r1\.html$/);
    expect(named("example-monday", 1, "a/b").html).toMatch(/^example-monday-r1-a-b~[0-9a-f]{8}\.html$/);
  });

  it("never give two different exports the same name, on a file system that ignores case too", () => {
    // IDs that look like each other's parts: the revision separator, a capital, a cleaned character, a long run.
    const ids = ["a", "A", "a-r1", "a-r1-r2", "r1", "r2", "x", "x-r1-build", "build", "build-r2", "Build", "a b", "a-b", "a~b", "a".repeat(60), `${"a".repeat(48)}b`, "///"];
    const seen = new Map<string, string>();
    for (const reviewId of ids) {
      for (const revision of [1, 2, 12]) {
        for (const reportId of [undefined, ...ids]) {
          const name = named(reviewId, revision, reportId).html.toLowerCase();
          const who = JSON.stringify([reviewId, revision, reportId]);
          expect(seen.get(name), `${who} and ${seen.get(name)} share ${name}`).toBeUndefined();
          seen.set(name, who);
        }
      }
    }
    expect(seen.size).toBe(ids.length * 3 * (ids.length + 1));
  });

  it("is what the page names as its source", () => {
    const result = renderExport({ request: MONDAY, decisions: MONDAY_DECISIONS, reportId: "build-health", exportedAt: EXPORTED_AT, revisioned: true });
    expect(result.files).toEqual({ html: "example-monday-2026-01-05-r1-build-health.html", json: "example-monday-2026-01-05-r1-build-health.json" });
    expect(open(result.html).document.body.textContent).toContain(result.files.json);
    // Without the flag, the names stay as they were.
    expect(renderExport({ request: MONDAY, decisions: MONDAY_DECISIONS, exportedAt: EXPORTED_AT }).files.html).toBe("example-monday-2026-01-05.html");
  });
});

describe("the colour schemes", () => {
  const { html } = renderExport({ request: MONDAY, decisions: MONDAY_DECISIONS, exportedAt: EXPORTED_AT });
  const { window } = open(html);

  // jsdom rewrites the spacing inside a value.
  const unspaced = (tokens: TokenMap) => Object.fromEntries(Object.entries(tokens).map(([name, value]) => [name, value.replace(/\s+/g, "")]));

  /** The root's tokens, and its `color-scheme`, for a viewer whose system asks for this scheme. */
  function rootStyle(scheme: "light" | "dark", page = window) {
    const tokens: TokenMap = {};
    const important = new Set<string>();
    let colorScheme = "";
    const apply = (rules: CSSRuleList) => {
      for (const rule of rules) {
        if (rule instanceof page.CSSMediaRule) {
          if (/^\(prefers-color-scheme:\s*dark\)$/.test(rule.media.mediaText) && scheme === "dark") apply(rule.cssRules);
        } else if (rule instanceof page.CSSStyleRule && rule.selectorText === ":root") {
          for (const name of rule.style) {
            if (!name.startsWith("--dp-") && name !== "color-scheme") continue;
            if (rule.style.getPropertyPriority(name) === "important") important.add(name);
            else if (important.has(name)) continue;
            const value = rule.style.getPropertyValue(name);
            if (name === "color-scheme") colorScheme = value;
            else tokens[name] = value;
          }
        }
      }
    };
    for (const sheet of page.document.styleSheets) apply(sheet.cssRules);
    return { tokens: unspaced(tokens), colorScheme };
  }

  it("are both in the file, and the viewer's system setting picks one", () => {
    expect(rootStyle("light")).toEqual({ tokens: unspaced(light), colorScheme: "light" });
    expect(rootStyle("dark")).toEqual({ tokens: unspaced(dark), colorScheme: "dark" });
  });

  it("keep an !important value over a later one without the marker", () => {
    const page = open("<style>:root{--dp-radius:8px !important;--dp-font:a}:root{--dp-radius:9px;--dp-font:b}</style>");
    expect(rootStyle("light", page).tokens).toEqual({ "--dp-radius": "8px", "--dp-font": "b" });
  });

  it("keep an !important color-scheme over a later one without the marker", () => {
    const page = open("<style>:root{color-scheme:light !important}:root{color-scheme:dark}</style>");
    expect(rootStyle("light", page).colorScheme).toBe("light");
    expect(rootStyle("light", open("<style>:root{color-scheme:light}:root{color-scheme:dark}</style>")).colorScheme).toBe("dark");
  });

  it("do not depend on the app's Appearance setting", () => {
    expect(html).not.toContain("[data-theme");
    expect(html).not.toContain("diffpanel:appearance");
  });

  it("follow the system in the minified stylesheet of a build too", () => {
    expect(followSystemScheme(":root{--dp-bg:#fff}:root[data-theme=dark]{--dp-bg:#000}:root[data-theme=dark] dialog::backdrop{--dp-scrim:#000}"))
      .toBe(":root{--dp-bg:#fff}@media (prefers-color-scheme:dark){:root{--dp-bg:#000}}@media (prefers-color-scheme:dark){:root dialog::backdrop{--dp-scrim:#000}}");
  });
});
