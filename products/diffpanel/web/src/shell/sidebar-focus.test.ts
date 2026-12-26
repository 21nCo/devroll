import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewSummary } from "../lib/api";
import { reviewPath } from "../lib/route";
import ReviewSidebar from "./ReviewSidebar.svelte";

// Synthetic reviews only: the repository is public.
const NOW = new Date(2026, 11, 17, 12, 0);
const at = (month: number, day: number) => new Date(2026, month, day, 9, 30).toISOString();

function summary(reviewId: string, changes: Partial<ReviewSummary> = {}): ReviewSummary {
  return {
    reviewId, revision: 1, title: `Sample ${reviewId}`, state: "open", createdAt: at(11, 10), submittedAt: null,
    url: `http://127.0.0.1:1/r/${reviewId}`, apiUrl: `http://127.0.0.1:1/api/reviews/${reviewId}`, ...changes,
  };
}
const submitted = (day = at(11, 16)): Partial<ReviewSummary> => ({ state: "submitted", submittedAt: day });
const report: Partial<ReviewSummary> = { decisionItems: 0 };
const edition = (date: string): Partial<ReviewSummary> => ({ ...report, series: { id: "sample-series", title: "Sample series" }, instanceDate: date });

const others = [summary("other-open"), summary("other-report", report), summary("other-done", submitted())];

/** Renders the sidebar and returns a refresh that waits until the focus has settled. */
function sidebar(reviews: ReviewSummary[]) {
  const props = { now: NOW, onopen: vi.fn(), onarchive: vi.fn() };
  const { rerender } = render(ReviewSidebar, { ...props, reviews: [...others, ...reviews] });
  return async (next: ReviewSummary[]) => {
    await rerender({ ...props, reviews: [...others, ...next] });
    await tick();
  };
}
const section = (name: string) => screen.getByRole("region", { name });
function link(reviewId: string, container: HTMLElement = document.body) {
  const found = [...container.querySelectorAll<HTMLElement>("a")].find((item) => item.getAttribute("href") === reviewPath(reviewId));
  if (!found) throw new Error(`No link to ${reviewId}`);
  return found;
}
function focus(element: HTMLElement) {
  element.focus();
  expect(document.activeElement).toBe(element);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("sidebar focus across a refresh", () => {
  it.each([
    ["Needs you", "Submitted", {}, submitted()],
    ["Reports", "Needs you", report, { decisionItems: 1 }],
    ["Needs you", "Reports", { decisionItems: 1 }, report],
  ])("follows a review from %s to %s without scrolling", async (from, to, before, after) => {
    const refresh = sidebar([summary("moving", before)]);
    focus(link("moving", section(from)));
    const focused = vi.spyOn(HTMLElement.prototype, "focus");
    await refresh([summary("moving", after)]);
    expect(document.activeElement).toBe(link("moving", section(to)));
    expect(focused.mock.calls).toEqual([[{ preventScroll: true }]]);
  });

  it("follows a review into and out of a series entry", async () => {
    const latest = summary("edition-two", edition("2026-12-02"));
    const refresh = sidebar([summary("edition-one", { decisionItems: 1 }), latest]);
    focus(link("edition-one", section("Needs you")));
    await refresh([summary("edition-one", edition("2026-12-01")), latest]);
    expect(document.activeElement).toBe(link("edition-two", section("Reports")));

    await refresh([summary("edition-one", edition("2026-12-01")), summary("edition-two", { ...edition("2026-12-02"), decisionItems: 1 })]);
    expect(document.activeElement).toBe(link("edition-two", section("Needs you")));
  });

  it("stays on a series entry when a newer edition arrives", async () => {
    const first = summary("edition-one", edition("2026-12-01"));
    const refresh = sidebar([first]);
    focus(link("edition-one"));
    await refresh([first, summary("edition-two", edition("2026-12-02"))]);
    expect(document.activeElement).toBe(link("edition-two", section("Reports")));
  });

  it("gives the focus to the line of a closed month and leaves the month closed", async () => {
    const refresh = sidebar([summary("moving")]);
    focus(link("moving"));
    await refresh([summary("moving", submitted(at(10, 20)))]);
    const month = link("moving").closest("details")!;
    expect(document.activeElement).toBe(month.querySelector("summary"));
    expect(month.open).toBe(false);
  });

  it("keeps the focus on the same review in the narrow rail", async () => {
    vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }));
    const refresh = sidebar([summary("moving")]);
    const rail = screen.getByRole("navigation", { name: "Reviews" });
    focus(within(rail).getByRole("link", { name: "Sample moving, needs you" }));
    await refresh([summary("moving", submitted(at(11, 1)))]);
    expect(document.activeElement).toBe(within(rail).getByRole("link", { name: "Sample moving, submitted" }));
  });

  it("leaves the focus on the filter box", async () => {
    const refresh = sidebar([summary("moving")]);
    const filter = screen.getByRole("textbox", { name: "Filter reviews" });
    focus(filter);
    await refresh([summary("moving", submitted())]);
    expect(document.activeElement).toBe(filter);
  });

  it("leaves the focus on a control in the review", async () => {
    const control = document.body.appendChild(document.createElement("button"));
    const refresh = sidebar([summary("moving")]);
    focus(link("moving"));
    focus(control);
    await refresh([summary("moving", submitted())]);
    expect(document.activeElement).toBe(control);
    control.remove();
  });

  it("leaves a focused row that stays in its section alone", async () => {
    const refresh = sidebar([summary("moving"), summary("staying")]);
    const row = link("staying");
    focus(row);
    const focused = vi.spyOn(HTMLElement.prototype, "focus");
    await refresh([summary("moving", submitted()), summary("staying")]);
    expect(document.activeElement).toBe(row);
    expect(focused).not.toHaveBeenCalled();
  });

  it("takes no other link when the Archive takes the review", async () => {
    const refresh = sidebar([summary("moving")]);
    focus(link("moving"));
    await refresh([summary("moving", { archivedAt: at(11, 17), archivedBy: "owner" })]);
    expect(document.activeElement).toBe(document.body);
  });

  it("takes no other link when the filter hides the review", async () => {
    const refresh = sidebar([summary("moving", { title: "Findable" }), summary("neighbour", { title: "Findable too" })]);
    await fireEvent.input(screen.getByRole("textbox", { name: "Filter reviews" }), { target: { value: "findable" } });
    focus(link("moving"));
    await refresh([summary("moving", { ...submitted(), title: "Renamed" }), summary("neighbour", { title: "Findable too" })]);
    expect(document.activeElement).toBe(document.body);
  });
});
