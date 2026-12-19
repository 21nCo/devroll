import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, type ReviewDecisionItem, type ReviewRequest, validateReviewRequest } from "diffpanel";
import { afterEach, expect, it, vi } from "vitest";
import type { StoredReview } from "../lib/api";
import ReviewScreen from "../review/ReviewScreen.svelte";
import SchemaDocs from "../schema-docs/SchemaDocs.svelte";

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
        externals: [{ id: "upstream", title: "EXAMPLE-1 Upstream change" }],
        edges: [
          { from: "upstream", to: "parser", kind: "blocks", ...(!legacy && { via: "EXAMPLE-1 blocks EXAMPLE-2" }) },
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

function show(request = roadmap(), container?: HTMLElement) {
  const result = validateReviewRequest(request);
  if (!result.valid) throw new Error(result.errors.join("\n"));
  const review: StoredReview = {
    request: result.request, decisions: createReviewDecisions(result.request, "0".repeat(64)),
    progress: [], replies: [], cursor: 0,
  };
  return render(ReviewScreen, { props: { review, onupdate: vi.fn(), onreload: vi.fn() }, ...(container && { container }) });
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
  expect(within(summer).getByText("EXAMPLE-1 Upstream change")).toBeTruthy();
  expect(within(autumn).getByRole("button", { name: "Move the reader" })).toBeTruthy();
  expect(within(graph()).getByRole("region", { name: "Winter release" })).toBeTruthy();
  const arrows = Array.from(graph().querySelectorAll("path[data-from]"), (path) => [
    path.getAttribute("data-from"), path.getAttribute("data-to"), path.getAttribute("d"), path.querySelector("title")?.textContent,
  ]);
  expect(arrows).toEqual([
    ["upstream", "parser", expect.stringMatching(/^M.+/), "EXAMPLE-1 blocks EXAMPLE-2"],
    ["parser", "reader", expect.stringMatching(/^M.+/), "Ship the parser blocks Move the reader"],
    ["reader", "winter", expect.stringMatching(/^M.+/), "Move the reader blocks Winter release"],
  ]);
  expect(within(band()).getByText("Dependencies (3)")).toBeTruthy();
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
