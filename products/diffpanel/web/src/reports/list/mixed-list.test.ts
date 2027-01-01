import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import {
  createReviewDecisions, isDecisionItem, reduceReviewDecisions, validateReviewRequest,
  type ReviewDecisionOperation, type ReviewRequest,
} from "diffpanel";
import { afterEach, expect, it, vi } from "vitest";
import monday from "../../../../examples/reports/monday-bundle.json";
import { createReviewClient, type StoredReview } from "../../lib/api";
import { reviewPath } from "../../lib/route";
import Shell from "../../shell/Shell.svelte";
import { runLabel } from "../model";
import { attentionCount } from "./model";

const AT = "2026-01-05T09:30:00Z";
const fixture = validateReviewRequest(monday);
if (!fixture.valid) throw new Error("The Monday bundle fixture must validate");
const mondayReview = fixture.request;

type Post = { action: string; body: Record<string, unknown> };
type Delays = {
  beforePost?: (post: Post) => Promise<void> | void;
  beforeGet?: (review: StoredReview) => Promise<void> | undefined;
};

function fixtureApi(request = mondayReview, delays?: Delays) {
  const { reviewId } = request;
  let review: StoredReview = {
    request, decisions: createReviewDecisions(request, "0".repeat(64)), progress: [], replies: [], cursor: 0,
  };
  const path = `/api/reviews/${reviewId}`;
  const posts: Post[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === "/api/reviews") return Response.json([]);
    if (url === path) {
      const current = review;
      await delays?.beforeGet?.(current);
      return Response.json(current);
    }
    if (!url.startsWith(`${path}/`) || init?.method !== "POST" || typeof init.body !== "string") return new Response(null, { status: 404 });
    const action = url.slice(path.length + 1);
    const body = JSON.parse(init.body) as Record<string, unknown>;
    const post = { action, body };
    posts.push(post);
    await delays?.beforePost?.(post);
    if (body.revision !== review.request.revision) return Response.json({ error: { code: "invalid_revision" } }, { status: 409 });

    let operation: ReviewDecisionOperation;
    const itemId = String(body.itemId);
    const line = String(body.line);
    switch (action) {
      case "read-report": case "acknowledge-report": operation = { type: action, itemId, at: AT }; break;
      case "unacknowledge-report": operation = { type: action, itemId }; break;
      case "ask-decision": operation = { type: action, itemId, line, at: AT }; break;
      case "withdraw-decision-ask": operation = { type: action, itemId, line }; break;
      case "accept-rest-confirmed": operation = { type: "accept-rest", decidedAt: AT }; break;
      case "submit-confirmed": operation = { type: "submit", submittedAt: AT }; break;
      default: return new Response(null, { status: 404 });
    }
    const result = reduceReviewDecisions(review.request, review.decisions, operation);
    if (!result.ok) return Response.json({ error: { message: result.reason } }, { status: 409 });
    review = { ...review, decisions: result.decisions, cursor: review.cursor + 1 };
    return Response.json(review.decisions);
  };
  const stream = { close: vi.fn(), onmessage: undefined as ((event: MessageEvent<string>) => void) | undefined };
  const client = createReviewClient(fetcher, () => stream as unknown as EventSource);
  function publishRevision() {
    const next = { ...review.request, revision: review.request.revision + 1 };
    review = { ...review, request: next, decisions: createReviewDecisions(next, "0".repeat(64)), cursor: review.cursor + 1 };
    stream.onmessage?.(new MessageEvent("message", {
      data: JSON.stringify({ reviewId, revision: next.revision, kind: "refresh_requested", itemId: null, sequence: review.cursor, createdAt: AT }),
    }));
  }
  return { client, posts, decisions: () => review.decisions, publishRevision };
}

async function open(request?: ReviewRequest, delays?: Delays) {
  const api = fixtureApi(request, delays);
  history.replaceState(null, "", reviewPath((request ?? mondayReview).reviewId));
  render(Shell, { client: api.client });
  await screen.findByRole("heading", { level: 1, name: (request ?? mondayReview).title });
  return api;
}

const cards = () => screen.getByRole("region", { name: "Report cards" });
const reports = () => screen.getByRole("region", { name: "This week's reports" });
const decisions = () => screen.getByRole("region", { name: "Needs your decision" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

it("puts the report cards and rows first, and orders linked decisions by their reports", async () => {
  const reversedReports = mondayReview.items.filter((item) => item.type === "report").reverse();
  const request = { ...mondayReview, items: [...mondayReview.items.filter(isDecisionItem), ...reversedReports] };
  const api = await open(request);
  expect(cards().compareDocumentPosition(reports()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(reports().compareDocumentPosition(decisions()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(cards()).getAllByRole("button")).toHaveLength(5);
  expect(within(cards()).getByRole("button", { name: /Build health.*Partial run/ })).toBeTruthy();
  expect(within(reports()).getByRole("button", { name: /Build health.*Example build routine/ })).toBeTruthy();
  expect(within(decisions()).getAllByRole("button").map((row) => row.dataset.item)).toEqual([
    "trim-sitemap", "quarantine-test", "retry-nightly",
  ]);
  expect(screen.getByRole("article", { name: "Weekly pulse" })).toBeTruthy();
  expect(screen.getByText("0 of 3 decided")).toBeTruthy();
  expect(screen.getByTestId("count-open").textContent).toBe("3");
  expect(await screen.findByText("1 of 5 reports read")).toBeTruthy();
  expect(api.posts).toEqual([{ action: "read-report", body: { revision: request.revision, itemId: "weekly-pulse" } }]);
  await fireEvent.click(within(decisions()).getAllByRole("button")[0]!);
  expect(within(await screen.findByRole("article", { name: "Remove 14 removed pages from the sitemap" })).getByText("1 of 3")).toBeTruthy();
});

it("marks a report read on open and saves or undoes each light action", async () => {
  const api = await open();
  const row = () => within(reports()).getByRole("button", { name: /^Flaky tests/ });
  const card = within(cards()).getByRole("button", { name: /^Flaky tests/ });
  expect(within(card).getByRole("img", { name: "Unread" })).toBeTruthy();
  await fireEvent.click(card);
  await screen.findByRole("heading", { name: "Flaky tests" });
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Flaky tests" }));
  await screen.findByText("2 of 5 reports read");
  expect(within(row()).queryByRole("img", { name: "Unread" })).toBeNull();
  expect(within(card).queryByRole("img", { name: "Unread" })).toBeNull();
  expect(row().getAttribute("aria-current")).toBe("true");

  await fireEvent.click(button("Acknowledge"));
  await waitFor(() => expect(within(row()).getByText("acknowledged")).toBeTruthy());
  await fireEvent.click(button("Undo acknowledgement"));
  await waitFor(() => expect(within(row()).queryByText("acknowledged")).toBeNull());

  const ask = screen.getByRole("button", { name: "Ask for a decision", description: /upload retries/ });
  await fireEvent.click(ask);
  await waitFor(() => expect(within(row()).getByText("1 asked")).toBeTruthy());
  await fireEvent.click(button("Withdraw decision ask"));
  await waitFor(() => expect(within(row()).queryByText("1 asked")).toBeNull());
  const { revision } = mondayReview;
  const itemId = "flaky-tests";
  expect(api.posts).toEqual([
    { action: "read-report", body: { revision, itemId: "weekly-pulse" } },
    { action: "read-report", body: { revision, itemId } },
    { action: "acknowledge-report", body: { revision, itemId } },
    { action: "unacknowledge-report", body: { revision, itemId } },
    { action: "ask-decision", body: { revision, itemId, line: "flaky-upload" } },
    { action: "withdraw-decision-ask", body: { revision, itemId, line: "flaky-upload" } },
  ]);
});

it("skips reports with Accept the rest and locks acknowledgements and asks after Submit", async () => {
  const api = await open();
  await fireEvent.click(within(reports()).getByRole("button", { name: /^Flaky tests/ }));
  await screen.findByText("2 of 5 reports read");
  await fireEvent.click(button(/^Accept the rest as recommended/));
  const rest = screen.getByRole("dialog", { name: "Accept the rest as recommended" });
  expect(within(rest).getByText("Accept the rest skips reports.")).toBeTruthy();
  await fireEvent.click(within(rest).getByRole("button", { name: "Accept 3" }));
  await screen.findByText("3 of 3 decided");
  expect(api.decisions().decisions.map((decision) => decision.itemId).sort()).toEqual([
    "quarantine-test", "retry-nightly", "trim-sitemap",
  ]);

  await fireEvent.click(button("Submit"));
  const submit = screen.getByRole("dialog", { name: "Submit 3 decisions" });
  expect(within(submit).getByText(/^2 of 5 reports read\./)).toBeTruthy();
  await fireEvent.click(within(submit).getByRole("button", { name: "Submit" }));
  await screen.findByTestId("submitted-view");
  expect((button("Acknowledge") as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "Ask for a decision" }).every((ask) => ask.disabled)).toBe(true);
});

it("marks both reports read when the first receipt is still in flight", async () => {
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  const api = await open(mondayReview, {
    beforePost: ({ action, body }) => action === "read-report" && body.itemId === "build-health" ? delayed : undefined,
  });
  try {
    await fireEvent.click(within(cards()).getByRole("button", { name: /^Build health/ }));
    // The receipt is sent once the report is on the page.
    await waitFor(() => expect(api.posts.at(-1)).toMatchObject({ action: "read-report", body: { itemId: "build-health" } }));
    expect(screen.queryByText("Loading report…")).toBeNull();
    await fireEvent.click(within(cards()).getByRole("button", { name: /^Flaky tests/ }));
    await screen.findByText("2 of 5 reports read");
    expect(api.decisions().reports?.filter(({ readAt }) => readAt).map(({ itemId }) => itemId)).toEqual(["weekly-pulse", "flaky-tests"]);
  } finally {
    release();
  }
  await screen.findByText("3 of 5 reports read");
});

it("keeps the read retry available after reselection and acknowledgement", async () => {
  let failed = false;
  await open(mondayReview, {
    beforePost: ({ action }) => {
      if (action !== "read-report" || failed) return;
      failed = true;
      throw new Error("Test network interruption");
    },
  });
  const row = within(reports()).getByRole("button", { name: /^Weekly pulse/ });
  await fireEvent.click(row);
  await screen.findByRole("button", { name: "Retry marking read" });
  await fireEvent.click(row);
  await fireEvent.click(button("Acknowledge"));
  await screen.findByRole("button", { name: "Undo acknowledgement" });
  await fireEvent.click(button("Retry marking read"));
  await screen.findByText("1 of 5 reports read");
  expect(screen.queryByRole("button", { name: "Retry marking read" })).toBeNull();
});

it("allows report actions on a new revision while the old revision's write is pending", async () => {
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  const api = await open(mondayReview, { beforePost: ({ action }) => action === "acknowledge-report" ? delayed : undefined });
  await fireEvent.click(within(cards()).getByRole("button", { name: /^Flaky tests/ }));
  await screen.findByText("2 of 5 reports read");
  try {
    await fireEvent.click(button("Acknowledge"));
    api.publishRevision();
    await screen.findByText(`revision ${mondayReview.revision + 1}`);
    await fireEvent.click(screen.getByRole("button", { name: "Ask for a decision", description: /upload retries/ }));
    await waitFor(() => expect(within(reports()).getByText("1 asked")).toBeTruthy());
  } finally {
    release();
  }
});

it("keeps Submit unavailable until a report action has saved", async () => {
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  const api = await open(mondayReview, { beforePost: ({ action }) => action === "acknowledge-report" ? delayed : undefined });
  await fireEvent.click(button(/^Accept the rest as recommended/));
  await fireEvent.click(button("Accept 3"));
  await screen.findByText("3 of 3 decided");
  await fireEvent.click(within(cards()).getByRole("button", { name: /^Flaky tests/ }));
  await screen.findByText("2 of 5 reports read");
  try {
    await fireEvent.click(button("Acknowledge"));
    expect(button("Submit").getAttribute("aria-disabled")).toBe("true");
    await fireEvent.click(button("Submit"));
    expect(screen.queryByRole("dialog", { name: "Submit 3 decisions" })).toBeNull();
    expect(api.posts.some(({ action }) => action.startsWith("submit"))).toBe(false);
  } finally {
    release();
  }
  await waitFor(() => expect(button("Submit").hasAttribute("aria-disabled")).toBe(false));
});

it("keeps report actions locked while an overlapping read forces Submit to reload", async () => {
  let allowRead!: () => void;
  let allowSubmit!: () => void;
  let allowRefresh!: () => void;
  const reading = new Promise<void>((resolve) => { allowRead = resolve; });
  const submitting = new Promise<void>((resolve) => { allowSubmit = resolve; });
  const refreshing = new Promise<void>((resolve) => { allowRefresh = resolve; });
  const api = await open(mondayReview, {
    beforePost: ({ action }) => action === "read-report" ? reading : action === "submit-confirmed" ? submitting : undefined,
    beforeGet: ({ decisions }) => decisions.state === "submitted" ? refreshing : undefined,
  });
  try {
    await fireEvent.click(button(/^Accept the rest as recommended/));
    await fireEvent.click(button("Accept 3"));
    await screen.findByText("3 of 3 decided");
    await fireEvent.click(within(cards()).getByRole("button", { name: /^Flaky tests/ }));
    await fireEvent.click(button("Submit"));
    const sheet = screen.getByRole("dialog", { name: "Submit 3 decisions" });
    await fireEvent.click(within(sheet).getByRole("button", { name: "Submit" }));
    allowRead();
    await within(sheet).findByText(/^2 of 5 reports read\./);
    allowSubmit();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Submit 3 decisions" })).toBeNull());
    expect(api.decisions().state).toBe("submitted");
    expect(screen.queryByTestId("submitted-view")).toBeNull();
    expect((button("Acknowledge") as HTMLButtonElement).disabled).toBe(true);
  } finally {
    allowRead();
    allowSubmit();
    allowRefresh();
  }
  await screen.findByTestId("submitted-view");
});

it("shows no report strip, group or read count for a decision-only review", async () => {
  const items = mondayReview.items.filter(isDecisionItem).map((item) => {
    const decision = { ...item };
    delete decision.fromReport;
    return decision;
  });
  const request = { ...mondayReview, items };
  delete request.bundle;
  await open(request);
  expect(screen.queryByRole("region", { name: "Report cards" })).toBeNull();
  expect(screen.queryByRole("region", { name: "This week's reports" })).toBeNull();
  expect(screen.queryByText(/reports read/)).toBeNull();
  expect(screen.getByText("0 of 3 decided")).toBeTruthy();
});

it("keeps a manually scrolled decision list in place across a snapshot refresh", async () => {
  const api = await open();
  await fireEvent.click(within(decisions()).getAllByRole("button")[0]!);
  const nav = screen.getByRole("navigation", { name: "Items" });
  const scroller = nav.querySelector<HTMLElement>(".scroll")!;
  const selected = within(nav).getByRole("button", { current: true });
  const listRect = vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 100));
  const rowRect = vi.spyOn(selected, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 250, 200, 40));
  try {
    scroller.scrollTop = 25;
    api.publishRevision();
    await screen.findByText(`revision ${mondayReview.revision + 1}`);
    expect(scroller.scrollTop).toBe(25);
  } finally {
    rowRect.mockRestore();
    listRect.mockRestore();
  }
});

it("says in each row how a report ran and how much there is to look at", async () => {
  await open();
  const row = (name: RegExp) => within(reports()).getByRole("button", { name });
  expect(within(row(/^Build health/)).getByText("Partial run")).toBeTruthy();
  expect(within(row(/^Build health/)).queryByText(/to look at/)).toBeNull();
  expect(row(/^Build health/).textContent).toContain("38 of 40");
  expect(within(row(/^Weekly pulse/)).queryByText("Partial run")).toBeNull();
  for (const [name, count] of [[/^Weekly pulse/, 3], [/^Flaky tests/, 2]] as const) expect(within(row(name)).getByText(`${count} to look at`)).toBeTruthy();
});

it("leaves out the run and the look-at count when there is nothing to say, and keeps a failed run's status", async () => {
  const items = mondayReview.items.map((item) => item.type !== "report" ? item : {
    ...item,
    report: {
      ...item.report, blocks: [{ type: "text" as const, text: "Nothing to look at." }],
      run: { at: AT, status: item.id === "flaky-tests" ? "failed" as const : "success" as const },
    },
  });
  await open({ ...mondayReview, items });
  expect(within(reports()).queryByText(/to look at/)).toBeNull();
  expect(within(reports()).queryByText("Partial run")).toBeNull();
  expect(within(within(reports()).getByRole("button", { name: /^Flaky tests/ })).getByText(runLabel("failed"))).toBeTruthy();
});

const withoutBundle = () => {
  const request = { ...mondayReview };
  delete request.bundle;
  return request;
};

it("opens a bundle on its main report, and marks it read", async () => {
  const api = await open();
  expect(screen.getByRole("article", { name: "Weekly pulse" })).toBeTruthy();
  await screen.findByText("1 of 5 reports read");
  expect(api.decisions().reports?.filter(({ readAt }) => readAt).map(({ itemId }) => itemId)).toEqual(["weekly-pulse"]);
});

it("opens a linked item of a bundle instead of its main report", async () => {
  const api = fixtureApi();
  history.replaceState(null, "", reviewPath(mondayReview.reviewId, { itemId: "retry-nightly" }));
  render(Shell, { client: api.client });
  await screen.findByRole("article", { name: "Retry the nightly build once when it stops early" });
  expect(screen.queryByRole("article", { name: "Weekly pulse" })).toBeNull();
  expect(api.posts).toEqual([]);
});

it("opens a review without a bundle on its first open decision", async () => {
  const api = await open(withoutBundle());
  expect(within(screen.getByRole("article")).getByText("1 of 3")).toBeTruthy();
  expect(screen.getByText("0 of 5 reports read")).toBeTruthy();
  expect(api.posts).toEqual([]);
});

const filters = () => screen.getByRole("group", { name: "Show items" });
const filterButton = (name: RegExp) => within(filters()).getByRole("button", { name });
const labels = () => within(filters()).getAllByRole("button").map((entry) => entry.textContent?.replace(/\s+/g, " ").trim());

it("puts the filters above the reports, with one for the reports alone", async () => {
  await open();
  expect(filters().compareDocumentPosition(reports()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(labels()).toEqual(["All 3", "Open 3", "Decided 0", "Stale 0", "Reports 5"]);
  expect(decisions()).toBeTruthy();

  await fireEvent.click(filterButton(/^Reports/));
  expect(filterButton(/^Reports/).getAttribute("aria-pressed")).toBe("true");
  expect(within(reports()).getAllByRole("button")).toHaveLength(5);
  expect(screen.queryByRole("region", { name: "Needs your decision" })).toBeNull();

  for (const name of [/^Open/, /^Decided/, /^Stale/]) {
    await fireEvent.click(filterButton(name));
    expect(screen.queryByRole("region", { name: "This week's reports" })).toBeNull();
  }
  expect(screen.getByText("No stale items.")).toBeTruthy();
  await fireEvent.click(filterButton(/^Open/));
  expect(within(decisions()).getAllByRole("button")).toHaveLength(3);
});

it("goes back to All when the picked item is one the filter hides", async () => {
  await open();
  await fireEvent.click(filterButton(/^Open/));
  await fireEvent.click(within(cards()).getByRole("button", { name: /^Flaky tests/ }));
  await waitFor(() => expect(filterButton(/^All/).getAttribute("aria-pressed")).toBe("true"));
  expect(within(reports()).getByRole("button", { name: /^Flaky tests/ }).getAttribute("aria-current")).toBe("true");

  await fireEvent.click(filterButton(/^Reports/));
  await fireEvent.click(within(reports()).getByRole("button", { name: /^Build health/ }));
  await screen.findByRole("article", { name: "Build health" });
  expect(filterButton(/^Reports/).getAttribute("aria-pressed")).toBe("true");
  await fireEvent.click(within(screen.getByRole("article")).getByRole("link", { name: "Open with evidence" }));
  await waitFor(() => expect(filterButton(/^All/).getAttribute("aria-pressed")).toBe("true"));
  expect(decisions()).toBeTruthy();
});

it("shows only the reports of a bundle that asks for no decision", async () => {
  await open({ ...mondayReview, items: mondayReview.items.filter((item) => item.type === "report") });
  expect(labels()).toEqual(["All 0", "Open 0", "Decided 0", "Stale 0", "Reports 5"]);
  expect(within(reports()).getAllByRole("button")).toHaveLength(5);
  expect(screen.queryByText(/^No .* items\.$|has no items/)).toBeNull();
  await fireEvent.click(filterButton(/^Open/));
  expect(screen.getByText("No open items.")).toBeTruthy();
  expect(screen.queryByText("This review has no items.")).toBeNull();
});

it("sums up the reports, and hides and shows their cards", async () => {
  await open();
  const flagged = mondayReview.items.filter((item) => item.type === "report" && attentionCount(item.report)).length;
  await screen.findByText(`Monday review: 5 reports · 1 read · ${flagged} with something to look at · nothing to decide here`);

  const collapse = button("Collapse");
  expect(collapse.getAttribute("aria-expanded")).toBe("true");
  await fireEvent.click(collapse);
  expect(screen.queryByRole("region", { name: "Report cards" })).toBeNull();
  expect(button("Expand").getAttribute("aria-expanded")).toBe("false");
  await fireEvent.click(within(reports()).getByRole("button", { name: /^Flaky tests/ }));
  await screen.findByRole("article", { name: "Flaky tests" });
  await fireEvent.click(button("Expand"));
  expect(within(cards()).getAllByRole("button")).toHaveLength(5);
});

it("counts on each card the undecided decisions its report raised", async () => {
  const items = mondayReview.items.map((item) => item.id === "quarantine-test" ? { ...item, fromReport: "build-health" } : item);
  await open({ ...mondayReview, items });
  const card = (name: RegExp) => within(cards()).getByRole("button", { name });
  expect(within(card(/^Build health/)).getByText("2 decisions")).toBeTruthy();
  expect(within(card(/^Site traffic/)).getByText("1 decision")).toBeTruthy();
  expect(within(card(/^Flaky tests/)).queryByText(/\d decisions?$/)).toBeNull();
  await fireEvent.click(button(/^Accept the rest as recommended/));
  await fireEvent.click(button("Accept 3"));
  await screen.findByText("3 of 3 decided");
  expect(within(cards()).queryByText(/\d decisions?$/)).toBeNull();
});
