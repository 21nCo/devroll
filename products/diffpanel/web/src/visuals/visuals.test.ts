import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, reduceReviewDecisions, type ReviewDecisionItem, type ReviewRequest, validateReviewRequest } from "diffpanel";
import { afterEach, expect, it, vi } from "vitest";
import type { StoredReview } from "../lib/api";
import ReviewScreen from "../review/ReviewScreen.svelte";
import SchemaDocs from "../schema-docs/SchemaDocs.svelte";
import { layoutGraph } from "./graph";
import ReleaseGraph from "./ReleaseGraph.svelte";
import ReleaseTimeline from "./ReleaseTimeline.svelte";

/** Synthetic roadmap. The legacy version uses a report item and omits both added fields. */
function roadmap({ legacy = false, visuals = true }: { legacy?: boolean; visuals?: boolean } = {}): ReviewRequest {
  function item(id: string, title: string): ReviewDecisionItem {
    return {
      id, title, group: "work", summary: `Review this change: ${title}.`,
      actions: [
        { id: "ship", kind: "accept", label: "Ship", outcome: "Scheduled for this release." },
        { id: "keep", kind: "reject", label: "Keep", outcome: "Keeps its current schedule." },
      ],
      recommended: "ship", recommendationReason: "The example is ready.", comment: { requiredFor: [] }, basis: [],
    };
  }
  return {
    schema: "diffpanel.review/1", reviewId: "example-roadmap", revision: 1, title: "Example roadmap",
    createdAt: "2026-12-15T12:00:00Z", requestedBy: { agent: "example-agent" }, ask: "Choose the sample release work.",
    groups: [{ id: "work", title: "Changes" }],
    items: [
      item("parser", "Ship the parser"),
      item("reader", "Move the reader"),
      {
        id: "notes", type: "report", title: "Roadmap notes", summary: "Old review report", group: "work",
        report: { source: "example-agent", blocks: [{ type: "text", text: "Existing report content." }] },
      },
    ],
    releases: [
      {
        id: "summer", title: "Summer release", done: true, forecast: "2027-06-14", forecastSource: "Example forecast",
        ...(!legacy && { doneLine: "The sample reader is available." }),
      },
      { id: "autumn", title: "Autumn release", done: false, forecast: null, forecastSource: null },
      { id: "winter", title: "Winter release", done: false, forecast: "After the example pilot", forecastSource: null },
    ],
    ...(visuals && { visuals: [
      {
        type: "graph",
        lanes: [
          { releaseId: "summer", nodes: ["parser"] },
          { releaseId: "autumn", nodes: ["reader", "notes"] },
        ],
        externals: [{ id: "upstream", title: "EXAMPLE-1 Upstream change", url: "https://example.test/issues/1" }],
        edges: [
          { from: "upstream", to: "parser", kind: "blocks", ...(!legacy && { via: "Source link EXAMPLE-1" }) },
          { from: "parser", to: "reader", kind: "blocks" },
          { from: "reader", to: "winter", kind: "blocks" },
        ],
      },
      { type: "timeline", entries: [
        { releaseId: "summer", items: ["parser"] },
        { releaseId: "autumn", items: ["reader", "notes"] },
      ] },
    ] }),
  };
}

function show(request = roadmap(), target?: HTMLElement) {
  const result = validateReviewRequest(request);
  if (!result.valid) throw new Error(result.errors.join("\n"));
  const review: StoredReview = {
    request: result.request, decisions: createReviewDecisions(result.request, "0".repeat(64)),
    progress: [], replies: [], cursor: 0,
  };
  return render(ReviewScreen, { props: { review, onupdate: vi.fn(), onreload: vi.fn() }, target });
}

const band = () => screen.getByRole("region", { name: "Roadmap" });
const graph = () => within(band()).getByRole("region", { name: "Release swimlanes" });

afterEach(() => {
  cleanup();
  localStorage.removeItem("diffpanel:roadmap-open:example-roadmap");
  document.querySelector("main")?.remove();
});

it("puts nodes in release lanes and draws directed dependencies, including an external issue and labels", () => {
  show();
  const summer = within(graph()).getByRole("region", { name: "Summer release" });
  const autumn = within(graph()).getByRole("region", { name: "Autumn release" });
  expect(within(summer).getByRole("button", { name: "Ship the parser" })).toBeTruthy();
  expect(within(summer).getByRole("link", { name: "EXAMPLE-1 Upstream change" }).getAttribute("href")).toBe("https://example.test/issues/1");
  expect(within(autumn).getByRole("button", { name: "Move the reader" })).toBeTruthy();
  expect(within(graph()).getByRole("region", { name: "Winter release" })).toBeTruthy();
  const arrows = Array.from(graph().querySelectorAll("path[data-from]"), (path) => [
    path.getAttribute("data-from"), path.getAttribute("data-to"), path.getAttribute("marker-end"), path.querySelector("title")?.textContent,
  ]);
  expect(arrows).toEqual([
    ["upstream", "parser", expect.stringMatching(/^url\(#.+-arrow\)$/), "Source link EXAMPLE-1"],
    ["parser", "reader", expect.stringMatching(/^url\(#.+-arrow\)$/), "Ship the parser blocks Move the reader"],
    ["reader", "winter", expect.stringMatching(/^url\(#.+-arrow\)$/), "Move the reader blocks Winter release"],
  ]);
  expect(within(band()).getByText("Dependencies (3)")).toBeTruthy();
  expect(within(band()).getByText("EXAMPLE-1 Upstream change blocks Ship the parser")).toBeTruthy();
  expect(within(band()).getByText("Source link EXAMPLE-1")).toBeTruthy();
});

it("routes dependencies between wrapped rows and releases without sharing routing channels", () => {
  const request = roadmap();
  const visual = request.visuals!.find((entry) => entry.type === "graph")!;
  for (const id of ["helper-one", "helper-two", "helper-three"]) {
    visual.externals.push({ id, title: id });
  }
  visual.lanes[0]!.nodes.push("helper-one", "helper-two", "helper-three", "upstream");
  visual.edges.push({ from: "helper-one", to: "notes", kind: "blocks" });
  const { lanes, edges } = layoutGraph(request, visual);
  const positions = new Map(lanes.flatMap(({ nodes }) => nodes.map((node) => [node.id, node] as const)));
  const right = Math.max(...[...positions.values()].map(({ x, w }) => x + w));
  const columns = new Set<number>();
  for (const { from, to, path } of edges.filter(({ to }) => to !== "winter")) {
    const source = positions.get(from)!;
    const target = positions.get(to)!;
    const coordinates = path.match(/^M([^,]+),(\S+) V(\S+) H(\S+) V(\S+) H(\S+) V(\S+)$/);
    expect(coordinates).not.toBeNull();
    const [start, bottom, rail, column, arrival, end, top] = coordinates!.slice(1).map(Number) as
      [number, number, number, number, number, number, number];
    expect(start).toBeGreaterThan(source.x);
    expect(start).toBeLessThan(source.x + source.w);
    expect(bottom).toBeGreaterThan(source.y);
    expect(rail).toBeGreaterThan(bottom);
    expect(column).toBeGreaterThan(right);
    expect(arrival).toBeLessThan(top);
    expect(end).toBeGreaterThan(target.x);
    expect(end).toBeLessThan(target.x + target.w);
    expect(top).toBe(target.y);
    columns.add(column);
  }
  expect(columns.size).toBe(3);
});

it("keeps dependencies whose external endpoints were declared in another graph", () => {
  const request = roadmap();
  const visual = request.visuals!.find((entry) => entry.type === "graph")!;
  visual.edges.push({ from: "unplaced", to: "other-external", kind: "blocks" });
  visual.externals.push({ id: "unplaced", title: "Unplaced issue" });
  request.visuals!.push({
    type: "graph", lanes: [], edges: [],
    externals: [{ id: "other-external", title: "Issue from another graph" }],
  });
  expect(validateReviewRequest(request).valid).toBe(true);
  const { lanes, edges } = layoutGraph(request, visual);
  expect(lanes.find(({ title }) => title === "Outside releases")?.nodes.map(({ id }) => id))
    .toEqual(["unplaced", "other-external"]);
  expect(edges.at(-1)?.relationship).toBe("Unplaced issue blocks Issue from another graph");
});

it("honors the lane of an explicitly placed release node", () => {
  const request = roadmap();
  const visual = request.visuals!.find((entry) => entry.type === "graph")!;
  visual.lanes[0]!.nodes.push("winter");
  expect(validateReviewRequest(request).valid).toBe(true);
  const { lanes, edges } = layoutGraph(request, visual);
  const winter = lanes.find(({ id }) => id === "summer")?.nodes.find(({ id }) => id === "winter");
  expect(winter).toBeDefined();
  expect(edges.find(({ to }) => to === "winter")?.path.endsWith(`H${winter!.x + winter!.w / 2} V${winter!.y}`)).toBe(true);
});

it("includes the decision label in graph and timeline item buttons", () => {
  const request = roadmap();
  const visual = request.visuals!.find((entry) => entry.type === "graph")!;
  const result = reduceReviewDecisions(request, createReviewDecisions(request, "0".repeat(64)), {
    type: "decide", itemId: "parser", actionId: "ship", decidedAt: request.createdAt,
  });
  if (!result.ok) throw new Error(result.reason);
  const decided = new Map(result.decisions.decisions.map((decision) => [decision.itemId, decision]));
  render(ReleaseGraph, { request, visual, decided, selected: null, onpick: vi.fn() });
  expect(screen.getByRole("button", { name: "Ship the parser, Ship" })).toBeTruthy();
  const timeline = request.visuals!.find((entry) => entry.type === "timeline")!;
  render(ReleaseTimeline, { request, visual: timeline, decided, selected: null, onpick: vi.fn() });
  expect(screen.getByRole("button", { name: "Ship the parser · Ship" }).textContent).toContain(" · Ship");
});

it("selects, focuses and reveals a node's item in the review screen", async () => {
  const main = document.createElement("main");
  const scrollBy = vi.fn();
  main.scrollBy = scrollBy;
  document.body.appendChild(main);
  const { container } = show(roadmap(), main);
  vi.spyOn(container.querySelector(".detailpane")!, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 340, 200, 150));
  vi.spyOn(main, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 220, 300));

  await fireEvent.click(within(graph()).getByRole("button", { name: "Move the reader" }));

  const title = screen.getByRole("heading", { name: "Move the reader", level: 2 });
  await waitFor(() => expect(document.activeElement).toBe(title));
  expect(scrollBy).toHaveBeenCalledWith({ top: 340 });
  const list = screen.getByRole("navigation", { name: "Items" });
  expect(within(list).getByRole("button", { name: /Move the reader/ }).getAttribute("aria-current")).toBe("true");
});

it("shows completion, dated and unscheduled forecasts, forecast sources, and timeline item links", async () => {
  show();
  await fireEvent.click(within(band()).getByRole("button", { name: "Timeline" }));
  const timeline = within(band()).getByRole("region", { name: "Release forecasts" });
  const summer = within(timeline).getByRole("region", { name: "Summer release" });
  expect(within(summer).getByText("Done")).toBeTruthy();
  expect(within(summer).getByText("The sample reader is available.")).toBeTruthy();
  expect(within(summer).getByText("2027-06-14").getAttribute("datetime")).toBe("2027-06-14");
  expect(within(summer).getByText("Source: Example forecast")).toBeTruthy();
  const autumn = within(timeline).getByRole("region", { name: "Autumn release" });
  expect(within(autumn).getByText("Not done")).toBeTruthy();
  expect(within(autumn).getByText("No forecast yet")).toBeTruthy();
  expect(within(timeline).getByText("After the example pilot")).toBeTruthy();
  await fireEvent.click(within(autumn).getByRole("button", { name: "Roadmap notes" }));
  expect(screen.getByText("Existing report content.")).toBeTruthy();
});

it("persists the disclosure across mounts", async () => {
  const toggle = () => within(band()).getByRole("button", { name: "Roadmap" });
  const first = show();
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  await fireEvent.click(toggle());
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(within(band()).queryByRole("region", { name: "Release swimlanes" })).toBeNull();
  first.unmount();

  const second = show();
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  await fireEvent.click(toggle());
  expect(graph()).toBeTruthy();
  second.unmount();
  show();
  expect(graph()).toBeTruthy();
});

it("leaves the roadmap out when a review sends no visuals", () => {
  show(roadmap({ visuals: false }));
  expect(screen.queryByRole("region", { name: "Roadmap" })).toBeNull();
  expect(screen.getByRole("heading", { name: "Ship the parser" })).toBeTruthy();
});

it("validates and renders older requests and reports without the two optional fields", async () => {
  show(roadmap({ legacy: true }));
  expect(graph().querySelector('path[data-from="upstream"] title')?.textContent)
    .toBe("EXAMPLE-1 Upstream change blocks Ship the parser");
  await fireEvent.click(within(graph()).getByRole("button", { name: "Roadmap notes" }));
  expect(screen.getByText("Existing report content.")).toBeTruthy();
  await fireEvent.click(within(band()).getByRole("button", { name: "Timeline" }));
  expect(within(band()).getByText("Done")).toBeTruthy();
  expect(within(band()).getByText("Source: Example forecast")).toBeTruthy();
});

it("lists both roadmap fields as optional in the generated schema documentation", () => {
  render(SchemaDocs);
  for (const name of ["releases[].doneLine", "visuals[].edges[].via"]) {
    const row = screen.getByText(name).closest("tr")!;
    expect(within(row).getByText("optional")).toBeTruthy();
  }
});
