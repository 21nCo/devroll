import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Evidence } from "../evidence/model";
import type { ScreenshotsEvidence } from "../evidence/screenshots/compare/pair";
import { daemonLibrary, type Shot } from "../evidence/screenshots/library";
import Screenshots from "../evidence/screenshots/Screenshots.svelte";
import screenshotsSource from "../evidence/screenshots/Screenshots.svelte?raw";
import type { DecisionClient, StoredReview } from "../lib/api";
import ReviewScreen from "./ReviewScreen.svelte";

// Synthetic review only: the repository is public.
const ref = (digit: string) => `sha256:${digit.repeat(64)}`;
const [BEFORE, AFTER, GONE] = [ref("a"), ref("b"), ref("c")];
const desktop: Shot = { id: "desktop", label: "Desktop", viewport: { width: 1440, height: 900 }, theme: "light", before: BEFORE, after: AFTER };
const phone: Shot = { id: "phone", label: "Phone", viewport: { width: 390, height: 844 }, theme: "light", before: BEFORE, after: BEFORE };
const added: Shot = { id: "added", label: "Settings", viewport: { width: 1440, height: 900 }, before: null, after: AFTER };
const broken: Shot = { id: "broken", label: "Tablet", viewport: { width: 760, height: 900 }, before: GONE, after: AFTER };

const block = (id: string, extra: Partial<ScreenshotsEvidence> = {}): ScreenshotsEvidence => ({
  type: "screenshots", id, title: `Sample ${id}`, for: { items: ["one"] }, shots: [desktop, phone], ...extra,
});
const link = (label: string): Evidence => ({ type: "link", label, url: "https://example.test/spec" });

const applyDecision = vi.fn<DecisionClient["applyDecision"]>();

function show(evidence: Evidence[]) {
  const request: ReviewRequest = {
    schema: "diffpanel.review/1", reviewId: "sample-review", revision: 1, title: "Sample review", ask: "Decide the sample item.",
    requestedBy: { agent: "sample-agent" }, createdAt: "2026-12-16T09:30:00.000Z", groups: [{ id: "first", title: "First group" }],
    items: [{
      id: "one", title: "Sample item", group: "first", summary: "A sample change to a screen.", recommended: "ship",
      recommendationReason: "The sample is small.", comment: { requiredFor: [] }, basis: [], evidence,
      actions: [{ id: "ship", kind: "accept", label: "Ship it", outcome: "The sample change ships." }],
    }],
  };
  const decisions = createReviewDecisions(request, "0".repeat(64), []);
  applyDecision.mockResolvedValue(decisions);
  const review: StoredReview = { request, decisions, progress: [], replies: [], cursor: 1 };
  return render(ReviewScreen, { review, client: { applyDecision }, onreload: () => {}, onupdate: () => {} });
}

const cards = () => screen.getAllByRole("region", { name: /^Screenshots: / });
const tab = (name: string | RegExp) => within(screen.getByRole("tablist", { name: "Viewports" })).getByRole("tab", { name });
const mode = (name: string) => screen.findByRole("button", { name });
const pressed = (element: HTMLElement) => element.getAttribute("aria-pressed");
const selected = (element: HTMLElement) => element.getAttribute("aria-selected");

let fetched: string[];
beforeEach(() => {
  fetched = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const query = new URL(path, "https://example.test").searchParams;
    const [before, after] = [query.get("before"), query.get("after")];
    fetched.push(`${before} ${after}`);
    if (before === GONE) return new Response(null, { status: 404 });
    return Response.json({
      beforeSize: { width: 144, height: 90 }, afterSize: { width: 144, height: 90 }, width: 144, height: 90,
      changedPixels: before === after ? 0 : 1296, totalPixels: 12960, areas: [],
    });
  }));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("shows one card in the evidence list, in the order the agent sent", async () => {
  show([link("First source"), block("checkout"), link("Second source")]);
  await mode("Slider");
  const [card, ...others] = cards();
  expect(others).toEqual([]);
  const evidence = screen.getByRole("region", { name: "Evidence" });
  expect(evidence.contains(card!)).toBe(true);
  const [first, second] = ["First source", "Second source"].map((name) => within(evidence).getByRole("link", { name }));
  expect(first!.compareDocumentPosition(card!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(card!.compareDocumentPosition(second!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("shows a card per block, each with its own viewport", async () => {
  show([block("option A"), block("option B")]);
  const [a, b] = cards();
  expect(cards().map((card) => card.getAttribute("aria-label"))).toEqual(["Screenshots: Sample option A", "Screenshots: Sample option B"]);
  await fireEvent.click(within(a!).getByRole("tab", { name: /^Phone/ }));
  expect(selected(within(a!).getByRole("tab", { name: /^Phone/ }))).toBe("true");
  expect(selected(within(b!).getByRole("tab", { name: /^Desktop/ }))).toBe("true");
});

it("opens in Slider, whatever mode was picked last, and offers the other modes and Mark changes", async () => {
  localStorage.setItem("diffpanel:screenshot-compare-mode", "onion");
  show([block("checkout")]);
  expect(pressed(await mode("Slider"))).toBe("true");
  expect(screen.getByRole("slider", { name: "Divider between before and after" })).toBeTruthy();
  await fireEvent.click(await mode("Mark changes"));
  expect(pressed(await mode("Mark changes"))).toBe("true");
  for (const name of ["Side by side", "Toggle", "Onion skin", "Changes"]) {
    await fireEvent.click(await mode(name));
    expect(pressed(await mode(name))).toBe("true");
  }
});

it("opens in the mode its block sets", async () => {
  show([block("checkout", { mode: "toggle" })]);
  expect(pressed(await mode("Toggle"))).toBe("true");
  expect(pressed(await mode("Slider"))).toBe("false");
});

it("switches viewports by tab and by [ and ], and loads each comparison once", async () => {
  show([block("checkout")]);
  await screen.findByAltText("Desktop, before");
  await waitFor(() => expect(tab("Phone Same")).toBeTruthy());
  await fireEvent.click(tab(/^Phone/));
  expect(await screen.findByAltText("Phone, before")).toBeTruthy();
  expect(screen.queryByAltText("Desktop, before")).toBeNull();
  await fireEvent.keyDown(tab(/^Phone/), { key: "]" });
  expect(selected(tab(/^Desktop/))).toBe("true");
  expect(document.activeElement).toBe(tab(/^Desktop/));
  await fireEvent.keyDown(tab(/^Desktop/), { key: "[" });
  expect(selected(tab(/^Phone/))).toBe("true");
  expect(document.activeElement).toBe(tab(/^Phone/));
  expect(fetched.sort()).toEqual([`${BEFORE} ${BEFORE}`, `${BEFORE} ${AFTER}`].sort());
});

it("ties each tab to the panel it opens, and moves between tabs with the arrow keys", async () => {
  // Two ids that differ only in signs still give two tabs.
  show([block("checkout", { shots: [desktop, { ...phone, id: "a b" }, { ...added, id: "a-b" }] })]);
  await mode("Slider");
  const tabs = within(screen.getByRole("tablist", { name: "Viewports" })).getAllByRole("tab");
  const opened = async (index: number) => {
    await waitFor(() => expect(tabs.map(selected)).toEqual(tabs.map((_, at) => String(at === index))));
    // One tab stop for the whole row.
    await waitFor(() => expect(tabs.map(({ tabIndex }) => tabIndex)).toEqual(tabs.map((_, at) => (at === index ? 0 : -1))));
    const panel = screen.getByRole("tabpanel");
    await waitFor(() => expect(panel.getAttribute("aria-labelledby")).toBe(tabs[index]!.id));
    await waitFor(() => expect(tabs[index]!.getAttribute("aria-controls")).toBe(panel.id));
    return panel;
  };
  expect(new Set(tabs.map(({ id }) => id)).size).toBe(3);
  expect((await opened(0)).contains(await screen.findByAltText("Desktop, before"))).toBe(true);
  tabs[0]!.focus();
  await fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
  expect((await opened(1)).contains(await screen.findByAltText("Phone, before"))).toBe(true);
  await waitFor(() => expect(document.activeElement).toBe(tabs[1]));
  await fireEvent.keyDown(tabs[1]!, { key: "End" });
  expect((await opened(2)).contains(screen.getByText("New screen"))).toBe(true);
  await waitFor(() => expect(document.activeElement).toBe(tabs[2]));
  await fireEvent.keyDown(tabs[2]!, { key: "]" });
  await opened(0);
  expect(document.activeElement).toBe(tabs[0]);
});

it("reaches the open panel with Tab, also when it holds no control", async () => {
  const uncompared: Shot = { ...broken, id: "uncompared", label: "Uncompared" };
  const { container } = show([block("checkout", {
    shots: [desktop, added, { ...added, id: "removed", label: "Removed", before: BEFORE, after: null }, uncompared, { ...broken, before: ref("d") }],
  })]);
  await mode("Slider");
  const tabStops = () => [...container.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [tabindex]")]
    .filter((element) => element.tabIndex >= 0 && !element.matches(":disabled"));
  const afterTab = (name: RegExp) => tabStops()[tabStops().indexOf(tab(name)) + 1];
  const panel = () => screen.getByRole("tabpanel");
  const bar = screen.getByRole("group", { name: /^Decision for/ });

  // A comparison brings its own controls, so the panel adds no stop before them.
  await waitFor(() => expect(tab(/^Desktop/).tabIndex).toBe(0));
  expect(panel().tabIndex).toBe(-1);
  expect(panel().contains(afterTab(/^Desktop/)!)).toBe(true);

  await fireEvent.error(container.querySelector(`img[hidden][src="/api/assets/${encodeURIComponent(ref("d"))}"]`)!);
  for (const [name, text] of [
    [/^Settings/, "New screen"], [/^Removed/, "Screen removed"], [/^Uncompared/, "Comparison unavailable"],
    [/^Tablet/, "The before image is missing from the library"],
  ] as const) {
    await fireEvent.click(tab(name));
    expect(panel().contains(await screen.findByText(text))).toBe(true);
    await waitFor(() => expect(tab(name).tabIndex).toBe(0));
    expect(afterTab(name)).toBe(panel());
    expect(panel().compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }

  await fireEvent.click(tab(/^Desktop/));
  await mode("Slider");
  expect(panel().tabIndex).toBe(-1);
});

it("takes the corners of the tabs from the shape tokens", () => {
  // The test page has no styles, so this reads the rules themselves.
  const radius = (role: string) => screenshotsSource.split("\n").find((line) => line.includes(`.tabs :global([role="${role}"]) {`))
    ?.match(/border-radius: ([^;]+);/)?.[1];
  expect(radius("tablist")).toBe("var(--dp-radius)");
  expect(radius("tab")).toMatch(/^var\(--uifn-shape-tab-radius, /);
});

it("keeps the divider and the mode while the viewport changes", async () => {
  show([block("checkout")]);
  const slider = await screen.findByRole<HTMLInputElement>("slider", { name: "Divider between before and after" });
  await waitFor(() => expect(tab("Phone Same")).toBeTruthy());
  await fireEvent.input(slider, { target: { value: "20" } });
  await fireEvent.click(tab(/^Phone/));
  expect(await screen.findByAltText("Phone, before")).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>("slider").value).toBe("20");
  await fireEvent.click(await mode("Toggle"));
  await fireEvent.click(tab(/^Desktop/));
  expect(await screen.findByRole("button", { name: "Toggle", pressed: true })).toBeTruthy();
});

it("opens a tab that exists when a refresh brings other shots", async () => {
  const props = { block: block("checkout"), library: daemonLibrary, switcher: "tabs" as const };
  const { rerender } = render(Screenshots, props);
  await fireEvent.click(tab(/^Phone/));
  expect(selected(tab(/^Phone/))).toBe("true");
  await rerender({ ...props, block: block("checkout", { shots: [added, desktop, { ...phone, label: "Handset" }] }) });
  await waitFor(() => expect(selected(tab(/^Handset/))).toBe("true"));
  await rerender({ ...props, block: block("checkout", { shots: [added, desktop] }) });
  await waitFor(() => expect(selected(tab(/^Settings/))).toBe("true"));
  expect(screen.getByRole("tabpanel").contains(screen.getByText("New screen"))).toBe(true);
});

it("marks each tab as changed, same, new or missing before it is opened", async () => {
  const { container } = show([block("checkout", { shots: [desktop, phone, added, broken] })]);
  await waitFor(() => expect(tab("Desktop Changed")).toBeTruthy());
  await waitFor(() => expect(tab("Phone Same")).toBeTruthy());
  expect(tab("Settings New")).toBeTruthy();
  expect(tab("Tablet")).toBeTruthy();
  await fireEvent.error(container.querySelector(`img[hidden][src="/api/assets/${encodeURIComponent(GONE)}"]`)!);
  expect(tab("Tablet Missing")).toBeTruthy();
  expect(selected(tab("Desktop Changed"))).toBe("true");
});

it("tells tabs with the same label apart", async () => {
  show([block("checkout", { shots: [desktop, { ...desktop, id: "dark", theme: "dark" }, phone] })]);
  await mode("Slider");
  expect(tab(/^Desktop · light/)).toBeTruthy();
  expect(tab(/^Desktop · dark/)).toBeTruthy();
  expect(tab(/^Phone/)).toBeTruthy();
  cleanup();

  show([block("checkout", { shots: [{ ...desktop, state: "Empty cart" }, { ...desktop, id: "full", state: "Full cart" }, phone] })]);
  await mode("Slider");
  expect(tab(/^Empty cart/)).toBeTruthy();
  expect(tab(/^Full cart/)).toBeTruthy();
});

it("shows a placeholder for a missing image and still takes the decision", async () => {
  const { container } = show([block("checkout", { shots: [broken] })]);
  await fireEvent.error(container.querySelector(`img[hidden][src="/api/assets/${encodeURIComponent(GONE)}"]`)!);
  expect(screen.getByText("The before image is missing from the library")).toBeTruthy();
  expect(screen.getByText(GONE)).toBeTruthy();
  expect(screen.getByAltText("Tablet, after")).toBeTruthy();
  const bar = screen.getByRole("group", { name: /^Decision for/ });
  await fireEvent.click(within(bar).getByRole("button", { name: /Ship it/ }));
  expect(applyDecision).toHaveBeenCalledWith("sample-review", 1, expect.objectContaining({ type: "decide", itemId: "one", actionId: "ship" }));
});
