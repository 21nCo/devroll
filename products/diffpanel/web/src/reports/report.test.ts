import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { createReviewDecisions, validateReviewRequest, type ReportBlock, type ReportLink, type ReviewReportItem, type ReviewRequest, type ReviewRequestItem } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import viteWeek from "../../../examples/reports/vite-week.json";
import type { StoredReview } from "../lib/api";
import ReviewScreen from "../review/ReviewScreen.svelte";
import { linkHref, PLACEHOLDER_BLOCKS, segments, type RunStatus } from "./model";
import ReportDetail from "./ReportDetail.svelte";

// Synthetic reports only: the repository is public.
const HOSTILE = `<img src=x onerror="alert(1)"><script>alert("x")</script>`;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

function report(blocks: ReportBlock[], extra: Partial<ReviewReportItem["report"]> = {}, id = "weekly"): ReviewReportItem {
  return {
    id, type: "report", title: `Sample report ${id}`, summary: "A synthetic report.",
    report: { source: "sample-routine", icon: "pulse", blocks, ...extra },
  };
}

const OTHER = report([{ type: "text", text: "The other report." }], {}, "other");

function show(item: ReviewReportItem, options: { mode?: "app" | "export"; navigate?: (link: ReportLink, from: string) => void; items?: ReviewRequestItem[] } = {}) {
  return render(ReportDetail, { item, items: options.items ?? [item, OTHER], mode: options.mode ?? "app", navigate: options.navigate });
}

const block = (container: HTMLElement, type: string) => container.querySelector<HTMLElement>(`[data-block="${type}"]`)!;

/** Every block type in a list of blocks, sections and columns included. */
function blockTypes(blocks: readonly ReportBlock[], into = new Set<string>()): Set<string> {
  for (const entry of blocks) {
    into.add(entry.type);
    if (entry.type === "section" || entry.type === "columns") blockTypes(entry.blocks, into);
  }
  return into;
}

afterEach(cleanup);

describe("report header", () => {
  const RUNS: [RunStatus, string, string][] = [
    ["success", "Ran", "ok"], ["partial", "Partial run", "warn"], ["failed", "Failed", "danger"], ["held", "Didn't run", "later"],
  ];

  it.each(RUNS)("shows the %s run chip with its label, note and previous run", (status, label, tone) => {
    const run = { at: "2026-12-14T08:00:00Z", status, note: "Sample run note.", previous: "2026-12-07T08:00:00Z" };
    const { container } = show(report([], { run }));
    const chip = container.querySelector<HTMLElement>(`[data-run="${status}"]`)!;
    expect(chip.textContent!.trim()).toBe(label);
    expect(chip.classList.contains(tone)).toBe(true);
    expect(chip.getAttribute("title")).toBe("Sample run note.");
    expect(screen.getByText("Sample run note.")).toBeTruthy();
    const times = [...container.querySelectorAll("time")].map((time) => time.getAttribute("datetime"));
    expect(times).toEqual([run.at, run.previous]);
    expect(container.querySelector("header")!.textContent).toContain(status === "held" ? "Was due" : "compared with");
  });

  it("shows the title, the source and its icon, and no chip without a run", () => {
    const { container } = show(report([]));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Sample report weekly");
    expect(screen.getByText("sample-routine")).toBeTruthy();
    expect(container.querySelector("h2 svg path")).toBeTruthy();
    expect(container.querySelector("[data-run]")).toBeNull();
    expect(container.querySelector("article")!.id).toBe("r-weekly");
  });

  it("names the report by its title even when its id holds a space", () => {
    show({ ...report([]), id: "Weekly summary" });
    expect(screen.getByRole("article", { name: "Sample report weekly" })).toBeTruthy();
  });
});

describe("report blocks", () => {
  it("renders text with inline links, and HTML or script in text as text", () => {
    const navigate = vi.fn();
    const { container } = show(report([
      { type: "text", id: "intro", text: `See [the other report](r:other#top) and [the site](https://example.test/a) ${HOSTILE}` },
    ]), { navigate });
    const text = block(container, "text");
    expect(text.id).toBe("r-weekly--intro");
    expect(text.textContent).toContain(HOSTILE);
    expect(container.querySelector("img, script")).toBeNull();
    const external = within(text).getByRole("link", { name: "the site" });
    expect(external.getAttribute("href")).toBe("https://example.test/a");
    expect(external.getAttribute("target")).toBe("_blank");
    expect(external.getAttribute("rel")).toBe("noopener noreferrer");
    const inside = within(text).getByRole("link", { name: "the other report" });
    expect(inside.getAttribute("href")).toBe("#r-other--top");
    expect(inside.getAttribute("target")).toBeNull();
    fireEvent.click(inside);
    expect(navigate).toHaveBeenCalledWith({ to: "other", at: "top" }, "weekly");
    fireEvent.click(external);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("reads inline links as the schema does and leaves anything else as text", () => {
    expect(segments("a [x](r:one) b")).toEqual([{ text: "a " }, { text: "x", link: { to: "one" } }, { text: " b" }]);
    expect(segments("[w](https://example.test/a_(b))!")).toEqual([{ text: "w", link: { url: "https://example.test/a_(b)" } }, { text: "!" }]);
    expect(segments("[bad](javascript:alert(1)) [ok]")).toEqual([{ text: "[bad](javascript:alert(1)) [ok]" }]);
    expect(segments("[a [b](r:one)")).toEqual([{ text: "[a " }, { text: "b", link: { to: "one" } }]);
    expect(segments("")).toEqual([]);
    expect(linkHref({ url: "javascript:alert(1)" })).toBeUndefined();
    expect(linkHref({ to: "one" })).toBe("#r-one");
  });

  it("renders stats with deltas, notes, tones and links", () => {
    const navigate = vi.fn();
    const { container } = show(report([{ type: "stats", id: "numbers", items: [
      { label: "PRs merged", value: "12", delta: { text: "+3", dir: "up", good: true }, tone: "ok", link: { to: "other" } },
      { label: "Failures", value: "2", delta: { text: "-1", dir: "down", good: false }, note: "Flaky", tone: "warn" },
      { label: "Open", value: "5", delta: { text: "same", dir: "flat" } },
    ] }]), { navigate });
    const stats = block(container, "stats");
    const tiles = [...stats.children] as HTMLElement[];
    expect(tiles.map((tile) => tile.querySelector(".value")!.textContent)).toEqual(["12", "2", "5"]);
    expect(tiles.map((tile) => ["good", "bad", "neutral"].find((name) => tile.querySelector(".delta")!.classList.contains(name)))).toEqual(["good", "bad", "neutral"]);
    expect(within(tiles[0]!).getByRole("img", { name: "Up" })).toBeTruthy();
    expect(within(tiles[1]!).getByRole("img", { name: "Down" })).toBeTruthy();
    expect(within(tiles[1]!).getByText("Flaky")).toBeTruthy();
    expect(tiles[1]!.classList.contains("tone-warn")).toBe(true);
    expect(tiles[0]!.tagName).toBe("A");
    expect(tiles[1]!.tagName).toBe("SPAN");
    fireEvent.click(tiles[0]!);
    expect(navigate).toHaveBeenCalledWith({ to: "other" }, "weekly");
  });

  it("renders bullets, changes and attention lists, line links and the empty text", () => {
    const { container } = show(report([
      { type: "list", style: "bullets", title: "Notes", items: [{ text: `Plain ${HOSTILE}` }, { text: "See [it](r:other)", link: { url: "https://example.test/b" } }] },
      { type: "list", style: "changes", items: [{ text: "Faster", dir: "up", good: true }, { text: "Added", dir: "new" }] },
      { type: "list", style: "attention", title: "Look at", items: [{ id: "flaky", text: "Flaky test", tone: "danger", link: { to: "other" } }] },
      { type: "list", style: "bullets", items: [], empty: "No notes this week." },
    ]));
    const lists = [...container.querySelectorAll<HTMLElement>('[data-block="list"]')];
    expect(lists).toHaveLength(4);
    expect(lists[0]!.textContent).toContain(HOSTILE);
    expect(container.querySelector("img, script")).toBeNull();
    expect(within(lists[0]!).getByRole("link", { name: "it" }).getAttribute("href")).toBe("#r-other");
    expect(within(lists[0]!).getByRole("link", { name: /Link/ }).getAttribute("href")).toBe("https://example.test/b");
    expect(within(lists[1]!).getByRole("img", { name: "Up" })).toBeTruthy();
    expect(within(lists[1]!).getByRole("img", { name: "New" })).toBeTruthy();
    expect(lists[2]!.querySelector(".eyebrow")!.textContent).toBe("Look at 1");
    const line = lists[2]!.querySelector("li")!;
    expect(line.id).toBe("r-weekly--flaky");
    expect(line.classList.contains("tone-danger")).toBe(true);
    expect(within(line).getByRole("link", { name: /Open/ }).getAttribute("href")).toBe("#r-other");
    expect(lists[3]!.textContent).toContain("No notes this week.");
  });

  it("renders a checklist with its count, notes and links", () => {
    const { container } = show(report([{ type: "checklist", title: "Release", items: [
      { text: "Tag [cut](r:other)", done: true, note: "Monday" },
      { text: "Notes written", done: false, link: { url: "https://example.test/c" } },
    ] }]));
    const checklist = block(container, "checklist");
    expect(checklist.querySelector(".eyebrow")!.textContent).toBe("Release 1/2");
    const lines = [...checklist.querySelectorAll("li")];
    expect(lines.map((line) => line.classList.contains("done"))).toEqual([true, false]);
    expect(lines[0]!.textContent).toContain("Done:");
    expect(within(lines[0]!).getByText("· Monday")).toBeTruthy();
    expect(within(lines[0]!).getByRole("link", { name: "cut" })).toBeTruthy();
    expect(within(lines[1]!).getByRole("link", { name: /Link/ }).getAttribute("href")).toBe("https://example.test/c");
  });

  it("renders columns and sections that open and close, starting as the agent set them", async () => {
    const { container } = show(report([
      { type: "columns", id: "pair", blocks: [{ type: "text", text: "Left" }, { type: "text", text: "Right" }] },
      { type: "section", id: "open-one", title: "Open section", note: "Two things", blocks: [{ type: "text", text: "Inside open" }] },
      { type: "section", id: "folded", title: "Folded section", collapsed: true, blocks: [{ type: "text", text: "Inside folded" }] },
    ]));
    const columns = block(container, "columns");
    expect(columns.id).toBe("r-weekly--pair");
    expect([...columns.querySelectorAll('[data-block="text"]')].map((entry) => entry.textContent)).toEqual(["Left", "Right"]);
    const [open, folded] = [...container.querySelectorAll<HTMLDetailsElement>('[data-block="section"]')];
    expect(open!.open).toBe(true);
    expect(open!.querySelector("summary")!.textContent).toContain("Two things");
    expect(folded!.open).toBe(false);
    expect(folded!.id).toBe("r-weekly--folded");
    folded!.open = true;
    await fireEvent(folded!, new Event("toggle"));
    expect(folded!.open).toBe(true);
    open!.open = false;
    await fireEvent(open!, new Event("toggle"));
    expect(open!.open).toBe(false);
  });

  it("renders the evidence blocks inside a report without the evidence heading", () => {
    const { container } = show(report([
      { type: "code", repo: "sample-org/sample-repo", path: "src/sample.ts", commit: COMMIT, startLine: 1, endLine: 1, excerpt: "const a = 1;" },
      { type: "diff", path: "src/sample.ts", patch: "@@ -1 +1 @@\n-a\n+b" },
      { type: "link", label: "Sample page", url: "https://example.test/page" },
      { type: "diagram", kind: "sequence", source: "sequenceDiagram\nA->>B: hello" },
      { type: "issues", issues: [{ identifier: "SAMPLE-1", title: "Sample issue", url: "https://example.test/issue/1", state: "Todo", team: "Sample" }] },
    ]));
    for (const type of ["code", "diff", "link", "diagram", "issues"]) {
      expect(container.querySelector(`[data-block="${type}"] [data-evidence="${type}"]`), type).toBeTruthy();
    }
    expect(screen.queryByText("Evidence")).toBeNull();
  });

  it("shows a placeholder naming each block whose piece has not landed", () => {
    const { container } = show(report([
      { type: "chart", kind: "bar", id: "trend", title: "Sample chart", series: [{ label: "a", value: 1 }] },
      { type: "table", id: "merged", title: "Sample table", columns: [{ label: "A" }], rows: [{ cells: ["1"] }] },
      { type: "report", to: "other" },
      { type: "decision", item: "missing-decision" },
    ]));
    const placeholders = [...container.querySelectorAll<HTMLElement>("[data-placeholder]")];
    expect(placeholders.map((entry) => entry.dataset.placeholder)).toEqual([...PLACEHOLDER_BLOCKS]);
    expect(placeholders.map((entry) => entry.id)).toEqual(["r-weekly--trend", "r-weekly--merged", "", ""]);
    expect(placeholders.map((entry) => entry.querySelector(".name")!.textContent)).toEqual([
      "Chart: Sample chart", "Table: Sample table", "Report card: Sample report other", "Decision: missing-decision",
    ]);
  });
});

describe("render modes", () => {
  it("keeps in-report links as in-page anchors in export mode", () => {
    const navigate = vi.fn();
    const { container } = show(report([{ type: "text", text: "Go to [other](r:other#top)." }]), { mode: "export", navigate });
    const link = within(block(container, "text")).getByRole("link", { name: "other" });
    expect(link.getAttribute("href")).toBe("#r-other--top");
    fireEvent.click(link);
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByText("No decision needed.")).toBeNull();
  });
});

describe("the Vite week example", () => {
  const request = viteWeek as unknown as ReviewRequest;
  const items = request.items;
  const reports = items.filter((item): item is ReviewReportItem => item.type === "report");

  it("is a valid request with a report", () => {
    expect(validateReviewRequest(viteWeek).valid).toBe(true);
    expect(reports.length).toBeGreaterThan(0);
  });

  it.each(reports.map((item) => [item.id, item] as const))("renders every block type of %s, with placeholders only for blocks owned elsewhere", (_id, item) => {
    const { container } = show(item, { items });
    const owned = new Set<string>(PLACEHOLDER_BLOCKS);
    for (const type of blockTypes(item.report.blocks)) {
      if (owned.has(type)) expect(container.querySelector(`[data-placeholder="${type}"]`), type).toBeTruthy();
      else expect(container.querySelector(`[data-block="${type}"]`), type).toBeTruthy();
    }
    const placeholders = [...container.querySelectorAll<HTMLElement>("[data-placeholder]")].map((entry) => entry.dataset.placeholder!);
    expect(placeholders.every((type) => owned.has(type))).toBe(true);
  });
});

describe("the review screen", () => {
  function storedReports(): StoredReview {
    const req: ReviewRequest = {
      schema: "diffpanel.review/1", reviewId: "sample-reports", revision: 1, title: "Sample reports",
      ask: "Read the sample reports.", requestedBy: { agent: "sample-agent" }, createdAt: "2026-12-16T09:30:00.000Z",
      groups: [],
      items: [report([{ type: "text", text: "Read [the other one](r:other)." }]), OTHER],
    };
    return { request: req, decisions: createReviewDecisions(req, "0".repeat(64), []), progress: [], replies: [], cursor: 1 };
  }

  it("follows a link to an anchor in the same report, opening the folded section that holds it", async () => {
    const review = storedReports();
    review.request.items[0] = report([
      { type: "text", text: "Read [the detail](r:weekly#detail)." },
      { type: "section", id: "folded", title: "Folded", collapsed: true, blocks: [{ type: "text", id: "detail", text: "The detail." }] },
    ]);
    expect(validateReviewRequest(review.request).valid).toBe(true);
    render(ReviewScreen, { review, onupdate: vi.fn(), onreload: vi.fn() });
    const section = document.querySelector<HTMLDetailsElement>("#r-weekly--folded")!;
    expect(section.open).toBe(false);
    await fireEvent.click(screen.getByRole("link", { name: "the detail" }));
    expect(section.open).toBe(true);
    expect(document.activeElement).toBe(document.getElementById("r-weekly--detail"));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Sample report weekly");
  });

  it("takes a link to the report itself back to its title", async () => {
    const review = storedReports();
    review.request.items[0] = report([{ type: "text", text: "Back to [the start](r:weekly)." }]);
    render(ReviewScreen, { review, onupdate: vi.fn(), onreload: vi.fn() });
    await fireEvent.click(screen.getByRole("link", { name: "the start" }));
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
  });

  it("opens a review without decisions on its first report, and a link opens its target report", async () => {
    const review = storedReports();
    expect(validateReviewRequest(review.request).valid).toBe(true);
    render(ReviewScreen, { review, onupdate: vi.fn(), onreload: vi.fn() });
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Sample report weekly");
    await fireEvent.click(screen.getByRole("link", { name: "the other one" }));
    expect((await screen.findByRole("heading", { level: 2 })).textContent).toBe("Sample report other");
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
  });
});
