import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, reduceReviewDecisions, type ReportBlock, type ReviewDecisionItem, type ReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createReviewClient, type DecisionChange, type DecisionClient, type ReviewClient, type ReviewReply, type StoredReview } from "../lib/api";
import { reviewProgress } from "../lib/review";
import { reviewPath } from "../lib/route";
import Shell from "../shell/Shell.svelte";
import ReviewScreen from "./ReviewScreen.svelte";

// Synthetic review only: the repository is public.
const CREATED = "2026-12-16T09:30:00.000Z";
const SNAPSHOT = "0".repeat(64);

function request(): ReviewRequest {
  const actions = [
    { id: "ship", kind: "accept" as const, label: "Ship it", outcome: "The sample change ships as proposed." },
    { id: "drop", kind: "reject" as const, label: "Drop it", outcome: "The sample change is dropped." },
    { id: "rework", kind: "custom" as const, label: "Rework", outcome: "The agent reworks the sample change." },
  ];
  const item = (id: string, group: string, extra: Partial<ReviewDecisionItem> = {}): ReviewDecisionItem => ({
    id, title: `Sample item ${id}`, group, summary: `What sample item ${id} is about.`, actions,
    recommended: "ship", recommendationReason: "The sample is small.", comment: { requiredFor: ["rework"] }, basis: [],
    ...extra,
  });
  return {
    schema: "diffpanel.review/1", reviewId: "sample-review", revision: 2, title: "Sample review",
    ask: "Decide each sample item.", requestedBy: { agent: "sample-agent" }, createdAt: CREATED,
    groups: [{ id: "first", title: "First group" }, { id: "empty", title: "Empty group" }, { id: "second", title: "Second group" }],
    items: [
      item("one", "first", {
        badges: ["P1", "small"], proposal: "Replace the sample flag with a setting.",
        related: [{ label: "Sample spec", url: "https://example.test/spec", note: "Section 2" }],
        links: [{ target: "three", kind: "blocks" }],
      }),
      item("two", "first"),
      item("three", "second"),
      item("four", "second"),
    ],
  };
}

function stored(options: { decisions?: ReviewDecisions; stale?: string[]; replies?: ReviewReply[] } = {}): StoredReview {
  const req = request();
  return {
    request: req,
    decisions: options.decisions ?? createReviewDecisions(req, SNAPSHOT, options.stale ?? []),
    progress: [], replies: options.replies ?? [], cursor: 1,
  };
}

/** A fake daemon that applies changes with the same reducer the store uses. */
function fakeDaemon(review: StoredReview) {
  let current = review.decisions;
  const calls: DecisionChange[] = [];
  const client: DecisionClient = {
    applyDecision: vi.fn(async (_reviewId: string, revision: number, change: DecisionChange) => {
      calls.push(change);
      if (revision !== review.request.revision) throw new ApiError(409, "Stale revision", "invalid_revision");
      const result = reduceReviewDecisions(review.request, current, change.type === "clear"
        ? change
        : { ...change, decidedAt: "2026-12-17T10:00:00.000Z" });
      if (!result.ok) throw new ApiError(400, result.reason, result.reason.replaceAll("-", "_"));
      current = result.decisions;
      return current;
    }),
  };
  return { client, calls };
}

function renderScreen(review = stored(), client: DecisionClient | undefined = fakeDaemon(review).client) {
  const onreload = vi.fn();
  const view = render(ReviewScreen, { review, client, onreload, onupdate: (decisions: ReviewDecisions) => {
    review = { ...review, decisions };
    void view.rerender({ review });
  } });
  return { ...view, onreload };
}

const list = () => screen.getByRole("navigation", { name: "Items" });
const row = (id: string) => list().querySelector<HTMLElement>(`[data-item="${id}"]`)!;
const bar = () => screen.getByRole("group", { name: /^Decision for/ });
const action = (label: string) => within(bar()).getByRole("button", { name: new RegExp(`^\\S*\\s*${label}`) });
const outcome = () => screen.getByTestId("outcome").textContent!.replace(/\s+/g, " ").trim();
const count = (filter: string) => screen.getByTestId(`count-${filter}`).textContent;

afterEach(() => cleanup());

describe("item list", () => {
  it("groups items in request order and leaves out empty groups", () => {
    renderScreen();
    const groups = within(list()).getAllByRole("region");
    expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual(["First group", "Second group"]);
    expect(within(groups[0]!).getAllByRole("button").map((button) => button.dataset.item)).toEqual(["one", "two"]);
    expect(within(groups[1]!).getAllByRole("button").map((button) => button.dataset.item)).toEqual(["three", "four"]);
    expect(within(groups[0]!).getByText("0/2")).toBeTruthy();
  });

  it("keeps an open report on the page when a new revision adds its first bar chart", async () => {
    const withBlocks = (revision: number, blocks: ReportBlock[]): StoredReview => {
      const review = stored();
      review.request = { ...review.request, revision, items: [{ id: "brief", type: "report", title: "Sample briefing", summary: "A synthetic report.", report: { source: "sample-agent", blocks } }] };
      return review;
    };
    const text: ReportBlock = { type: "text", text: "Read this." };
    const { rerender } = renderScreen(withBlocks(2, [text]));
    const article = screen.getByRole("article");
    await rerender({ review: withBlocks(3, [text, { type: "chart", kind: "bar", title: "Merged", series: [{ label: "alpha", value: 3 }] }]) });
    expect(screen.getByRole("article")).toBe(article);
    expect(screen.getByRole("figure", { name: "Merged" })).toBeTruthy();
  });

  it("leaves read-only report items out of the decision list", () => {
    const review = stored();
    review.request.items.unshift({ id: "brief", type: "report", title: "Sample briefing", summary: "A synthetic report.", group: "first", report: { source: "sample-agent", blocks: [{ type: "text", text: "Nothing to decide." }] } });
    renderScreen(review);
    expect(list().querySelector('[data-item="brief"]')).toBeNull();
    expect(count("all")).toBe("4");
    expect(row("one").getAttribute("aria-current")).toBe("true");
    expect(within(screen.getByRole("article")).getByText("1 of 4")).toBeTruthy();
  });

  it("counts only decision items in the review's progress", () => {
    const review = stored();
    review.request.items.unshift({ id: "brief", type: "report", title: "Sample briefing", summary: "A synthetic report.", group: "first", report: { source: "sample-agent", blocks: [{ type: "text", text: "Nothing to decide." }] } });
    const decided = reduceReviewDecisions(review.request, review.decisions, { type: "decide", itemId: "one", actionId: "ship", decidedAt: CREATED });
    if (!decided.ok) throw new Error(decided.reason);
    expect(reviewProgress({ ...review, decisions: decided.decisions })).toMatchObject({ decided: 1, total: 4 });
  });

  it("shows the badges and the recommended action on each row", () => {
    renderScreen();
    expect(within(row("one")).getByText("P1")).toBeTruthy();
    expect(within(row("one")).getByText("small")).toBeTruthy();
    expect(within(row("two")).getByText("Recommended: Ship it")).toBeTruthy();
  });

  it("counts and filters All, Open, Decided and Stale", async () => {
    const review = stored({ stale: ["four"] });
    const decided = reduceReviewDecisions(review.request, review.decisions, {
      type: "decide", itemId: "two", actionId: "drop", decidedAt: CREATED,
    });
    if (!decided.ok) throw new Error(decided.reason);
    renderScreen({ ...review, decisions: decided.decisions });
    expect([count("all"), count("open"), count("decided"), count("stale")]).toEqual(["4", "3", "1", "1"]);
    expect(row("two").classList).toContain("k-reject");
    expect(row("four").classList).toContain("k-stale");
    expect(row("one").classList).toContain("k-open");

    await fireEvent.click(screen.getByRole("button", { name: /^Decided \d/ }));
    expect([...list().querySelectorAll("[data-item]")].map((element) => (element as HTMLElement).dataset.item)).toEqual(["two"]);
    await fireEvent.click(screen.getByRole("button", { name: /^Stale \d/ }));
    expect([...list().querySelectorAll("[data-item]")].map((element) => (element as HTMLElement).dataset.item)).toEqual(["four"]);
    expect(screen.getByRole("button", { name: /^Stale \d/ }).getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(screen.getByRole("button", { name: /^Open \d/ }));
    expect([...list().querySelectorAll("[data-item]")].map((element) => (element as HTMLElement).dataset.item)).toEqual(["one", "three", "four"]);
  });

  it("selects the first open item and shows the picked one", async () => {
    renderScreen();
    expect(row("one").getAttribute("aria-current")).toBe("true");
    await fireEvent.click(row("three"));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Sample item three");
    expect(row("three").getAttribute("aria-current")).toBe("true");
  });

  it("scrolls the selected row into view inside the list only", async () => {
    renderScreen();
    const scroller = list().querySelector<HTMLElement>(".scroll")!;
    const rects = new Map<Element, { top: number; bottom: number }>([[scroller, { top: 0, bottom: 100 }]]);
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const rect = rects.get(this) ?? { top: 0, bottom: 0 };
      return { ...rect, left: 0, right: 0, width: 0, height: rect.bottom - rect.top, x: 0, y: rect.top, toJSON: () => rect } as DOMRect;
    };
    try {
      rects.set(row("four"), { top: 300, bottom: 340 });
      await fireEvent.click(row("four"));
      await waitFor(() => expect(scroller.scrollTop).toBe(240));
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });
});

describe("detail", () => {
  it("shows the summary, proposal, badges, related links and links to other items", async () => {
    renderScreen();
    const detail = screen.getByRole("article");
    expect(within(detail).getByText("What sample item one is about.")).toBeTruthy();
    expect(within(detail).getByText("Replace the sample flag with a setting.")).toBeTruthy();
    expect(within(detail).getByText("P1")).toBeTruthy();
    expect(within(detail).getByRole("link", { name: "Sample spec" }).getAttribute("href")).toBe("https://example.test/spec");
    await fireEvent.click(within(detail).getByRole("button", { name: /blocks: Sample item three/ }));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Sample item three");
  });

  it("renders the owner's comment first, then the agent's replies in time order", async () => {
    const review = stored({
      replies: [
        { id: 2, itemId: "one", text: "The sample is reworked now.", createdAt: "2026-12-16T12:00:00.000Z" },
        { id: 1, itemId: "one", text: "Which part should change?", createdAt: "2026-12-16T10:00:00.000Z" },
        { id: 3, itemId: "two", text: "A reply on another item.", createdAt: "2026-12-16T10:30:00.000Z" },
      ],
    });
    const decided = reduceReviewDecisions(review.request, review.decisions, {
      type: "decide", itemId: "one", actionId: "rework", comment: "Keep the old name.", decidedAt: "2026-12-16T11:00:00.000Z",
    });
    if (!decided.ok) throw new Error(decided.reason);
    renderScreen({ ...review, decisions: decided.decisions });
    expect(row("two").getAttribute("aria-current")).toBe("true");
    await fireEvent.click(row("one"));
    const thread = screen.getByRole("region", { name: "Replies" });
    expect(within(thread).getAllByRole("listitem").map((entry) => entry.querySelector("p")!.textContent))
      .toEqual(["Keep the old name.", "Which part should change?", "The sample is reworked now."]);
    expect(within(thread).getAllByText(/sample-agent/)).toHaveLength(2);
    expect(within(thread).queryByText("A reply on another item.")).toBeNull();
  });
});

describe("decision bar", () => {
  it("marks the recommended action and follows hover and the choice in the outcome sentence", async () => {
    renderScreen();
    expect(within(action("Ship it")).getByText("Recommended")).toBeTruthy();
    expect(outcome()).toBe("Recommended: The sample change ships as proposed.");
    await fireEvent.mouseEnter(action("Drop it"));
    expect(outcome()).toBe("If chosen: The sample change is dropped.");
    await fireEvent.mouseLeave(action("Drop it"));
    expect(outcome()).toBe("Recommended: The sample change ships as proposed.");
    await fireEvent.click(action("Drop it"));
    await waitFor(() => expect(outcome()).toBe("Decided: The sample change is dropped."));
    await fireEvent.mouseEnter(action("Ship it"));
    expect(outcome()).toBe("If chosen: The sample change ships as proposed.");
  });

  it("decides, changes and clears an item", async () => {
    const review = stored();
    const { client, calls } = fakeDaemon(review);
    renderScreen(review, client);
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(action("Ship it").getAttribute("aria-pressed")).toBe("true"));
    expect(count("decided")).toBe("1");
    expect(within(row("one")).getByText("Ship it")).toBeTruthy();

    await fireEvent.click(action("Drop it"));
    await waitFor(() => expect(action("Drop it").getAttribute("aria-pressed")).toBe("true"));
    expect(action("Ship it").getAttribute("aria-pressed")).toBe("false");
    expect(row("one").classList).toContain("k-reject");

    await fireEvent.click(within(bar()).getByRole("button", { name: "Clear decision" }));
    await waitFor(() => expect(count("decided")).toBe("0"));
    expect(row("one").getAttribute("aria-current")).toBe("true");
    expect(action("Drop it").getAttribute("aria-pressed")).toBe("false");
    expect(calls.map((call) => call.type)).toEqual(["decide", "change", "clear"]);
    expect(calls[0]).toEqual({ type: "decide", itemId: "one", actionId: "ship" });
  });

  it("keeps a required comment from blocking only the actions that need it", async () => {
    const review = stored();
    const { client, calls } = fakeDaemon(review);
    renderScreen(review, client);
    const comment = screen.getByRole("textbox", { name: "Comment for the agent" });
    expect(comment.getAttribute("placeholder")).toContain("needed for Rework");

    await fireEvent.click(action("Rework"));
    expect(screen.getByRole("alert").textContent).toContain("Add a comment to choose Rework");
    expect(calls).toEqual([]);
    expect(action("Rework").getAttribute("aria-pressed")).toBe("false");

    await fireEvent.input(comment, { target: { value: "Rename the sample flag first." } });
    expect(screen.queryByRole("alert")).toBeNull();
    await fireEvent.click(action("Rework"));
    await waitFor(() => expect(action("Rework").getAttribute("aria-pressed")).toBe("true"));
    expect(calls).toEqual([{ type: "decide", itemId: "one", actionId: "rework", comment: "Rename the sample flag first." }]);
  });

  it("saves an edited comment on a decided item and refuses to blank a required one", async () => {
    const review = stored();
    const { client, calls } = fakeDaemon(review);
    renderScreen(review, client);
    const comment = screen.getByRole("textbox", { name: "Comment for the agent" });
    await fireEvent.input(comment, { target: { value: "First note." } });
    await fireEvent.click(action("Rework"));
    await waitFor(() => expect(action("Rework").getAttribute("aria-pressed")).toBe("true"));

    await fireEvent.input(comment, { target: { value: "Second note." } });
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save comment" })).toBeNull());
    expect(calls.at(-1)).toEqual({ type: "change", itemId: "one", actionId: "rework", comment: "Second note." });

    await fireEvent.input(comment, { target: { value: "  " } });
    expect(screen.getByRole("alert").textContent).toContain("Rework needs a comment");
    expect((screen.getByRole("button", { name: "Save comment" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a refused change and reloads the review on a conflict", async () => {
    const client: DecisionClient = {
      applyDecision: vi.fn(async () => { throw new ApiError(409, "Stale revision", "invalid_revision"); }),
    };
    const { onreload } = renderScreen(stored(), client);
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved"));
    expect(onreload).toHaveBeenCalledTimes(1);
    expect(action("Ship it").getAttribute("aria-pressed")).toBe("false");
  });

  it("keeps an unsaved comment while the owner looks at another item", async () => {
    renderScreen();
    await fireEvent.input(screen.getByRole("textbox", { name: "Comment for the agent" }), { target: { value: "Half a thought." } });
    await fireEvent.click(row("two"));
    expect((screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement).value).toBe("");
    await fireEvent.click(row("one"));
    expect((screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement).value).toBe("Half a thought.");
  });

  it("keeps the edited comment when a clear is refused", async () => {
    const review = stored();
    const { client } = fakeDaemon(review);
    renderScreen(review, client);
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(action("Ship it").getAttribute("aria-pressed")).toBe("true"));
    vi.mocked(client.applyDecision).mockRejectedValueOnce(new ApiError(500, "Disk full"));
    const comment = screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement;
    await fireEvent.input(comment, { target: { value: "Not lost." } });
    await fireEvent.click(within(bar()).getByRole("button", { name: "Clear decision" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not save: Disk full"));
    expect(comment.value).toBe("Not lost.");
    expect(action("Ship it").getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps text typed while a comment save is in flight", async () => {
    const review = stored();
    const { client } = fakeDaemon(review);
    renderScreen(review, client);
    const comment = screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement;
    await fireEvent.input(comment, { target: { value: "First." } });
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(action("Ship it").getAttribute("aria-pressed")).toBe("true"));
    let release!: () => void;
    const apply = vi.mocked(client.applyDecision).getMockImplementation()!;
    vi.mocked(client.applyDecision).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return apply(...args);
    });
    await fireEvent.input(comment, { target: { value: "Second." } });
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await fireEvent.input(comment, { target: { value: "First." } });
    release();
    await waitFor(() => expect(within(row("one")).queryByText("Ship it")).toBeTruthy());
    await waitFor(() => expect(screen.getByRole("button", { name: "Save comment" })).toBeTruthy());
    expect(comment.value).toBe("First.");
  });

  it("keeps keyboard focus in the screen when deciding, clearing and moving on", async () => {
    renderScreen();
    action("Ship it").focus();
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(action("Ship it").getAttribute("aria-pressed")).toBe("true"));
    expect(document.activeElement).toBe(action("Ship it"));
    within(bar()).getByRole("button", { name: "Clear decision" }).focus();
    await fireEvent.click(within(bar()).getByRole("button", { name: "Clear decision" }));
    await waitFor(() => expect(within(bar()).queryByRole("button", { name: "Clear decision" })).toBeNull());
    await waitFor(() => expect(bar().contains(document.activeElement)).toBe(true));
    await fireEvent.click(screen.getByRole("button", { name: /Next undecided/ }));
    await waitFor(() => expect(document.activeElement?.id).toBe("item-title"));
    expect(document.activeElement?.textContent).toBe("Sample item two");
  });

  it("treats an item ID that names an object property like any other", async () => {
    const review = stored();
    review.request.items[0] = { ...review.request.items[0]!, id: "constructor" };
    review.decisions = createReviewDecisions(review.request, SNAPSHOT);
    const { client, calls } = fakeDaemon(review);
    renderScreen(review, client);
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(action("Ship it").getAttribute("aria-pressed")).toBe("true"));
    expect(calls).toEqual([{ type: "decide", itemId: "constructor", actionId: "ship" }]);
  });

  it("settles a saved comment even when the owner opened another item meanwhile", async () => {
    const review = stored();
    const { client } = fakeDaemon(review);
    renderScreen(review, client);
    const box = () => screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement;
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(action("Ship it").getAttribute("aria-pressed")).toBe("true"));
    let release!: () => void;
    const apply = vi.mocked(client.applyDecision).getMockImplementation()!;
    vi.mocked(client.applyDecision).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return apply(...args);
    });
    await fireEvent.input(box(), { target: { value: "Saved while away." } });
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await fireEvent.click(row("two"));
    release();
    await waitFor(() => expect(within(row("one")).getByLabelText("Has a comment")).toBeTruthy());
    await fireEvent.click(row("one"));
    expect(screen.queryByRole("button", { name: "Save comment" })).toBeNull();
    await fireEvent.click(within(bar()).getByRole("button", { name: "Clear decision" }));
    await waitFor(() => expect(count("decided")).toBe("0"));
    expect(box().value).toBe("Saved while away.");
  });

  it("leaves focus in the comment box when the owner types while a clear is sent", async () => {
    const review = stored();
    const { client } = fakeDaemon(review);
    renderScreen(review, client);
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(action("Ship it").getAttribute("aria-pressed")).toBe("true"));
    let release!: () => void;
    const apply = vi.mocked(client.applyDecision).getMockImplementation()!;
    vi.mocked(client.applyDecision).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return apply(...args);
    });
    within(bar()).getByRole("button", { name: "Clear decision" }).focus();
    await fireEvent.click(within(bar()).getByRole("button", { name: "Clear decision" }));
    const box = screen.getByRole("textbox", { name: "Comment for the agent" });
    box.focus();
    release();
    await waitFor(() => expect(count("decided")).toBe("0"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.activeElement).toBe(box);
  });

  it("returns focus to the comment box after saving a comment", async () => {
    renderScreen();
    const box = screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement;
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(action("Ship it").getAttribute("aria-pressed")).toBe("true"));
    await fireEvent.input(box, { target: { value: "A note." } });
    const save = screen.getByRole("button", { name: "Save comment" });
    save.focus();
    await fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save comment" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it("is read-only once the review is submitted", () => {
    const review = stored();
    const submitted = reduceReviewDecisions(review.request, review.decisions, { type: "submit", submittedAt: CREATED });
    if (!submitted.ok) throw new Error(submitted.reason);
    renderScreen({ ...review, decisions: submitted.decisions });
    expect((action("Ship it") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement).disabled).toBe(true);
  });
});

describe("in the shell", () => {
  it("does not let a late decision answer replace a snapshot loaded meanwhile", async () => {
    const review = stored();
    let current = review;
    const daemon = fakeDaemon(review);
    let release!: () => void;
    const reloads: (() => void)[] = [];
    const client: ReviewClient & DecisionClient = {
      listReviews: vi.fn(async () => []),
      getReview: vi.fn(async () => current),
      watch: vi.fn((_reviewId, _cursor, handlers) => {
        reloads.push(() => handlers.onevent({ kind: "reopened", itemId: null, sequence: 9, reviewId: review.request.reviewId, revision: 2, createdAt: CREATED }));
        return () => undefined;
      }),
      applyDecision: vi.fn(async (...args: Parameters<DecisionClient["applyDecision"]>) => {
        const answer = await daemon.client.applyDecision(...args);
        await new Promise<void>((resolve) => (release = resolve));
        return answer;
      }),
    };
    history.replaceState(null, "", reviewPath(review.request.reviewId));
    try {
      render(Shell, { client });
      await waitFor(() => expect(screen.getByRole("group", { name: /^Decision for/ })).toBeTruthy());
      await fireEvent.click(action("Ship it"));
      await waitFor(() => expect(release).toBeTypeOf("function"));
      // Another tab decides item two and this tab loads that newer snapshot before the answer arrives.
      current = { ...review, decisions: await daemon.client.applyDecision("sample-review", 2, { type: "decide", itemId: "two", actionId: "drop" }) };
      reloads[0]!();
      await waitFor(() => expect(count("decided")).toBe("2"));
      // From here loads never finish, so only the late answer could change the screen.
      vi.mocked(client.getReview).mockImplementation(() => new Promise(() => undefined));
      release();
      await waitFor(() => expect(vi.mocked(client.applyDecision).mock.results[0]!.type).toBe("return"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(count("decided")).toBe("2");
    } finally {
      history.replaceState(null, "", "/");
    }
  });
});

describe("decision client", () => {
  it("posts the change against the revision and returns the daemon's decisions", async () => {
    const answer = stored().decisions;
    const fetcher = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));
    const client = createReviewClient(fetcher as unknown as typeof fetch, () => { throw new Error("No streams in this test"); });
    await expect(client.applyDecision("sample review", 2, { type: "decide", itemId: "one", actionId: "ship", comment: "A note." }))
      .resolves.toEqual(answer);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/reviews/sample%20review/decide");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ revision: 2, itemId: "one", actionId: "ship", comment: "A note." });
  });

  it("raises the daemon's error code", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: { code: "comment_required", message: "comment-required" } }), { status: 400 }));
    const client = createReviewClient(fetcher as unknown as typeof fetch, () => { throw new Error("No streams in this test"); });
    await expect(client.applyDecision("sample-review", 2, { type: "clear", itemId: "one" }))
      .rejects.toMatchObject({ status: 400, code: "comment_required" });
  });
});

/** The review with one more decision (or the same decision changed), as the daemon would store it after its event `cursor`. */
function decide(review: StoredReview, itemId: string, actionId: string, cursor: number, comment?: string): StoredReview {
  const result = reduceReviewDecisions(review.request, review.decisions, {
    type: review.decisions.decisions.some((entry) => entry.itemId === itemId) ? "change" : "decide",
    itemId, actionId, decidedAt: `2026-12-17T10:00:${String(cursor).padStart(2, "0")}.000Z`, ...(comment === undefined ? {} : { comment }),
  });
  if (!result.ok) throw new Error(result.reason);
  return { ...review, decisions: result.decisions, cursor };
}

function without(review: StoredReview, itemId: string, cursor: number): StoredReview {
  const result = reduceReviewDecisions(review.request, review.decisions, { type: "clear", itemId });
  if (!result.ok) throw new Error(result.reason);
  return { ...review, decisions: result.decisions, cursor };
}

function submitted(review: StoredReview, cursor: number): StoredReview {
  const result = reduceReviewDecisions(review.request, review.decisions, { type: "submit", submittedAt: "2026-12-17T11:00:00.000Z" });
  if (!result.ok) throw new Error(result.reason);
  return { ...review, decisions: result.decisions, cursor };
}

/** A Shell over a daemon whose reads and answers the test releases by hand. */
function heldShell(first: StoredReview) {
  const reads: ((review: StoredReview) => void)[] = [];
  const writes: ((answer: ReviewDecisions & { cursor?: number }) => void)[] = [];
  let holding = false;
  let current = first;
  let wake!: () => void;
  const client: ReviewClient & DecisionClient = {
    listReviews: vi.fn(async () => []),
    getReview: vi.fn(() => (holding ? new Promise<StoredReview | null>((resolve) => reads.push(resolve)) : Promise.resolve(current))),
    watch: vi.fn((_reviewId, _cursor, handlers) => {
      wake = () => handlers.onevent({ kind: "reopened", itemId: null, sequence: 9, reviewId: first.request.reviewId, revision: 2, createdAt: CREATED });
      return () => undefined;
    }),
    applyDecision: vi.fn(() => new Promise<ReviewDecisions & { cursor?: number }>((resolve) => writes.push(resolve))),
  };
  return {
    client, reads, writes,
    /** From here every read waits for the test. */
    hold: () => { holding = true; },
    /** Reads answer at once with this snapshot. */
    serve: (review: StoredReview) => { holding = false; current = review; },
    /** The daemon's stream announces a change: the page reads again. */
    wake: () => wake(),
    reads_: () => vi.mocked(client.getReview).mock.calls.length,
  };
}

async function openShell(shell: ReturnType<typeof heldShell>, review: StoredReview) {
  history.replaceState(null, "", reviewPath(review.request.reviewId));
  render(Shell, { client: shell.client });
  await waitFor(() => expect(screen.getByRole("group", { name: /^Decision for/ })).toBeTruthy());
}

const answerFor = (review: StoredReview) => ({ ...review.decisions, cursor: review.cursor });

/** A decided item is cleared (and the clear answered) while a read that began before the clear is still waiting. */
async function clearWhileReading() {
  const decided = decide(stored(), "one", "ship", 3);
  const cleared = without(decided, "one", 4);
  const shell = heldShell(decided);
  await openShell(shell, decided);
  await fireEvent.click(row("one"));
  shell.hold();
  shell.wake();
  await waitFor(() => expect(shell.reads).toHaveLength(1));
  await fireEvent.click(within(bar()).getByRole("button", { name: "Clear decision" }));
  await waitFor(() => expect(shell.writes).toHaveLength(1));
  shell.writes[0]!(answerFor(cleared));
  await waitFor(() => expect(count("decided")).toBe("0"));
  return { decided, cleared, shell };
}

describe("snapshot and answer ordering", () => {
  afterEach(() => history.replaceState(null, "", "/"));

  it("does not bring a cleared decision back from a read that started before the clear", async () => {
    const { decided: before, cleared, shell } = await clearWhileReading();
    // The read that began before the clear finishes after it, still showing the decision.
    shell.reads[0]!(before);
    await waitFor(() => expect(shell.reads).toHaveLength(2));
    expect(count("decided")).toBe("0");
    shell.reads[1]!(cleared);
    await waitFor(() => expect(shell.reads_()).toBeGreaterThanOrEqual(3));
    expect(count("decided")).toBe("0");
  });

  it("shows an answer that is newer than a snapshot loaded while it was in flight", async () => {
    const base = stored();
    const shell = heldShell(base);
    await openShell(shell, base);
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(shell.writes).toHaveLength(1));
    // A read that began before the write lands first, with the older state.
    shell.serve({ ...base, cursor: 3 });
    shell.wake();
    await waitFor(() => expect(shell.reads_()).toBe(2));
    shell.hold();
    shell.writes[0]!(answerFor(decide(base, "one", "ship", 4)));
    await waitFor(() => expect(within(row("one")).getByText("Ship it")).toBeTruthy());
  });

  it("ignores an answer older than a newer snapshot, whichever arrived first", async () => {
    const base = stored();
    const shell = heldShell(base);
    await openShell(shell, base);
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(shell.writes).toHaveLength(1));
    // Another tab changed the same item afterwards; this tab reads that state first.
    shell.serve(decide(decide(base, "one", "ship", 4), "one", "drop", 5));
    shell.wake();
    await waitFor(() => expect(within(row("one")).getByText("Drop it")).toBeTruthy());
    shell.hold();
    shell.writes[0]!(answerFor(decide(base, "one", "ship", 4)));
    await waitFor(() => expect(vi.mocked(shell.client.applyDecision).mock.results).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(within(row("one")).getByText("Drop it")).toBeTruthy();
    expect(within(row("one")).queryByText("Ship it")).toBeNull();
  });

  it("does not let a late item answer undo a newer submitted state", async () => {
    const base = stored();
    const shell = heldShell(base);
    await openShell(shell, base);
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(shell.writes).toHaveLength(1));
    const locked = submitted(decide(base, "one", "ship", 4), 5);
    shell.serve(locked);
    shell.wake();
    await waitFor(() => expect((action("Ship it") as HTMLButtonElement).disabled).toBe(true));
    shell.hold();
    shell.writes[0]!(answerFor(decide(base, "one", "ship", 4)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((action("Ship it") as HTMLButtonElement).disabled).toBe(true);
  });

  it("settles a comment draft only once the shown snapshot carries the saved comment", async () => {
    const base = decide(stored(), "one", "ship", 3);
    const shell = heldShell(base);
    await openShell(shell, base);
    await fireEvent.click(row("one"));
    const box = () => screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement;
    await fireEvent.input(box(), { target: { value: "Keep me." } });
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(shell.writes).toHaveLength(1));
    // A snapshot loads while the save is in flight, so the shell drops the save's answer (it carries no cursor).
    shell.serve({ ...base, cursor: 4 });
    shell.wake();
    await waitFor(() => expect(shell.reads_()).toBe(2));
    shell.hold();
    shell.writes[0]!({ ...decide(base, "one", "ship", 5, "Keep me.").decisions });
    await waitFor(() => expect(shell.reads).toHaveLength(1));
    // The comment is not on screen yet: the draft stays, so the text is not lost.
    expect(box().value).toBe("Keep me.");
    expect(screen.getByRole("button", { name: "Save comment" })).toBeTruthy();
    shell.reads[0]!(decide(base, "one", "ship", 5, "Keep me."));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save comment" })).toBeNull());
    expect(box().value).toBe("Keep me.");
  });

  it.each([
    ["a changed decision", /Drop it/, (review: StoredReview) => decide(review, "one", "drop", 5)],
    ["a cleared decision", /Clear decision/, (review: StoredReview) => without(review, "one", 5)],
  ])("drops the agent's progress badge for %s", async (_name, button, next) => {
    const base = { ...decide(stored(), "one", "ship", 3), progress: [{ itemId: "one", status: "applied" as const, note: null }] };
    const shell = heldShell(base);
    await openShell(shell, base);
    await fireEvent.click(row("one"));
    expect(screen.getByText("Agent applied this")).toBeTruthy();
    shell.hold();
    await fireEvent.click(within(bar()).getByRole("button", { name: button }));
    await waitFor(() => expect(shell.writes).toHaveLength(1));
    shell.writes[0]!(answerFor(next(base)));
    // The reload is still pending, so only the applied answer can have removed the badge.
    await waitFor(() => expect(screen.queryByText("Agent applied this")).toBeNull());
  });
});

describe("decision bar and list edge cases", () => {
  const box = () => screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement;

  it("asks before saving a draft against a decision another tab changed", async () => {
    const base = decide(stored(), "one", "ship", 3);
    const { client, calls } = fakeDaemon(base);
    const { rerender } = renderScreen(base, client);
    await fireEvent.click(row("one"));
    await fireEvent.input(box(), { target: { value: "Fine as it is." } });
    // Another tab changes the action while the draft is open.
    await rerender({ review: decide(base, "one", "drop", 4) });
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    expect(calls).toEqual([]);
    expect(screen.getByRole("alert").textContent).toContain("started while the decision was Ship it. It is now Drop it");
    await fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(box().value).toBe("Fine as it is.");
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await fireEvent.click(screen.getByRole("button", { name: "Save with Drop it" }));
    expect(calls).toEqual([{ type: "change", itemId: "one", actionId: "drop", comment: "Fine as it is." }]);
  });

  it("asks the same when the chosen action is pressed again with the draft", async () => {
    const base = decide(stored(), "one", "ship", 3);
    const { client, calls } = fakeDaemon(base);
    const { rerender } = renderScreen(base, client);
    await fireEvent.click(row("one"));
    await fireEvent.input(box(), { target: { value: "Written for ship." } });
    await rerender({ review: decide(base, "one", "drop", 4) });
    await fireEvent.click(action("Drop it"));
    expect(calls).toEqual([]);
    expect(screen.getByRole("button", { name: "Save with Drop it" })).toBeTruthy();
  });

  it("saves a draft at once when the decision did not move", async () => {
    const base = decide(stored(), "one", "ship", 3);
    const { client, calls } = fakeDaemon(base);
    renderScreen(base, client);
    await fireEvent.click(row("one"));
    await fireEvent.input(box(), { target: { value: "Same action." } });
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(calls).toEqual([{ type: "change", itemId: "one", actionId: "ship", comment: "Same action." }]));
  });

  it("scrolls a selected row into view when clearing makes it re-enter the Open filter", async () => {
    const base = decide(stored(), "one", "ship", 3);
    const review = fakeDaemon(base);
    renderScreen(base, review.client);
    await fireEvent.click(row("one"));
    await fireEvent.click(screen.getByRole("button", { name: /^Open \d/ }));
    expect(list().querySelector('[data-item="one"]')).toBeNull();
    const scroller = list().querySelector<HTMLElement>(".scroll")!;
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const rect = this === scroller ? { top: 0, bottom: 100 } : (this as HTMLElement).dataset?.item === "one" ? { top: 300, bottom: 340 } : { top: 0, bottom: 0 };
      return { ...rect, left: 0, right: 0, width: 0, height: rect.bottom - rect.top, x: 0, y: rect.top, toJSON: () => rect } as DOMRect;
    };
    try {
      await fireEvent.click(within(bar()).getByRole("button", { name: "Clear decision" }));
      await waitFor(() => expect(row("one")).toBeTruthy());
      await waitFor(() => expect(scroller.scrollTop).toBe(240));
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });

  it("keeps the stored comment in the box after clearing the decision", async () => {
    const base = decide(stored(), "one", "rework", 3, "Needs the second case.");
    renderScreen(base, fakeDaemon(base).client);
    await fireEvent.click(row("one"));
    expect(box().value).toBe("Needs the second case.");
    await fireEvent.click(within(bar()).getByRole("button", { name: "Clear decision" }));
    await waitFor(() => expect(count("decided")).toBe("0"));
    expect(box().value).toBe("Needs the second case.");
    // The action that needs a comment can be chosen again without retyping it.
    await fireEvent.click(action("Rework"));
    await waitFor(() => expect(count("decided")).toBe("1"));
  });

  it("does not keep a seeded comment when the clear is refused", async () => {
    const base = decide(stored(), "one", "ship", 3, "Stored words.");
    const { client } = fakeDaemon(base);
    renderScreen(base, client);
    await fireEvent.click(row("one"));
    vi.mocked(client.applyDecision).mockRejectedValueOnce(new ApiError(500, "Disk full"));
    await fireEvent.click(within(bar()).getByRole("button", { name: "Clear decision" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not save: Disk full"));
    expect(box().value).toBe("Stored words.");
    expect(screen.queryByRole("button", { name: "Save comment" })).toBeNull();
  });

  it("numbers an item by its place in the list, which follows the groups", async () => {
    const review = stored();
    // The request lists the second group's item between the first group's.
    const [one, two, three, four] = review.request.items;
    review.request.items = [one!, three!, two!, four!];
    renderScreen(review);
    await fireEvent.click(row("two"));
    expect(within(screen.getByRole("article")).getByText("2 of 4")).toBeTruthy();
    await fireEvent.click(row("three"));
    expect(within(screen.getByRole("article")).getByText("3 of 4")).toBeTruthy();
  });

  it("keeps a failed save with its item while the owner looks at another one", async () => {
    const review = stored();
    let fail!: (failure: Error) => void;
    const client: DecisionClient = { applyDecision: vi.fn(() => new Promise<ReviewDecisions>((_resolve, reject) => (fail = reject))) };
    renderScreen(review, client);
    await fireEvent.click(action("Ship it"));
    await fireEvent.click(row("two"));
    fail(new ApiError(500, "Disk full"));
    await waitFor(() => expect(vi.mocked(client.applyDecision)).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(screen.queryByRole("alert")).toBeNull();
    await fireEvent.click(row("one"));
    expect(screen.getByRole("alert").textContent).toContain("Could not save: Disk full");
    // The error stays with its item through another round trip, until that item is tried again.
    await fireEvent.click(row("two"));
    await fireEvent.click(row("one"));
    expect(screen.getByRole("alert").textContent).toContain("Could not save: Disk full");
    vi.mocked(client.applyDecision).mockImplementation(() => new Promise<ReviewDecisions>(() => undefined));
    await fireEvent.click(action("Ship it"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("saves a comment edit that only changes its leading or trailing whitespace", async () => {
    const base = decide(stored(), "one", "ship", 3, "Note");
    const { client, calls } = fakeDaemon(base);
    renderScreen(base, client);
    await fireEvent.click(row("one"));
    expect(screen.queryByRole("button", { name: "Save comment" })).toBeNull();
    await fireEvent.input(box(), { target: { value: "  Note" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(calls).toEqual([{ type: "change", itemId: "one", actionId: "ship", comment: "  Note" }]));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save comment" })).toBeNull());
    expect(box().value).toBe("  Note");
  });

  it("does not offer a save for a blank edit of a blank comment", async () => {
    const base = decide(stored(), "one", "ship", 3);
    renderScreen(base, fakeDaemon(base).client);
    await fireEvent.click(row("one"));
    await fireEvent.input(box(), { target: { value: "   " } });
    expect(screen.queryByRole("button", { name: "Save comment" })).toBeNull();
  });
});

describe("review round fixes", () => {
  afterEach(() => history.replaceState(null, "", "/"));
  const box = () => screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement;

  it("shows a read taken after a saved change even when its cursor is lower (a restored store)", async () => {
    const before = decide(stored(), "one", "ship", 5);
    const shell = heldShell(before);
    await openShell(shell, before);
    shell.hold();
    shell.wake();
    await waitFor(() => expect(shell.reads).toHaveLength(1));
    // The first read comes from a store that counts from a lower cursor; the page reads once more and then shows it.
    shell.reads[0]!({ ...stored(), cursor: 2 });
    await waitFor(() => expect(shell.reads).toHaveLength(2));
    expect(count("decided")).toBe("1");
    shell.reads[1]!({ ...stored(), cursor: 2 });
    await waitFor(() => expect(count("decided")).toBe("0"));
  });

  it("does not let a late item answer undo an answer without a cursor that was shown after it was sent", async () => {
    const base = stored();
    const shell = heldShell(base);
    await openShell(shell, base);
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(shell.writes).toHaveLength(1));
    await fireEvent.click(screen.getByRole("button", { name: /^Accept the rest as recommended/ }));
    await fireEvent.click(screen.getByRole("button", { name: /^Accept \d/ }));
    await waitFor(() => expect(shell.writes).toHaveLength(2));
    const rest = reduceReviewDecisions(base.request, base.decisions, { type: "accept-rest", decidedAt: CREATED });
    if (!rest.ok) throw new Error(rest.reason);
    shell.hold();
    shell.writes[1]!(rest.decisions);
    await waitFor(() => expect(count("decided")).toBe("4"));
    shell.writes[0]!(answerFor(decide(base, "one", "ship", 4)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(count("decided")).toBe("4");
  });

  it("keeps a draft begun on an undecided item marked as such through later keystrokes", async () => {
    const base = stored();
    const { client, calls } = fakeDaemon(base);
    const { rerender } = renderScreen(base, client);
    await fireEvent.input(box(), { target: { value: "Written before any decision." } });
    await rerender({ review: decide(base, "one", "drop", 4) });
    await fireEvent.input(box(), { target: { value: "Written before any decision.!" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    expect(calls).toEqual([]);
    expect(screen.getByRole("alert").textContent).toContain("started while the decision was not made");
  });

  it("does not ask about a change this tab made itself while the owner kept typing", async () => {
    const base = decide(stored(), "one", "ship", 3);
    const { client, calls } = fakeDaemon(base);
    renderScreen(base, client);
    await fireEvent.click(row("one"));
    await fireEvent.input(box(), { target: { value: "X" } });
    const apply = vi.mocked(client.applyDecision).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(client.applyDecision).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return apply(...args);
    });
    await fireEvent.click(action("Drop it"));
    await fireEvent.input(box(), { target: { value: "Xy" } });
    release();
    await waitFor(() => expect(within(row("one")).getByText("Drop it")).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(calls.at(-1)).toEqual({ type: "change", itemId: "one", actionId: "drop", comment: "Xy" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks again when the action changes once more while the confirmation is open, and keeps focus in the box", async () => {
    const base = decide(stored(), "one", "ship", 3);
    const { client, calls } = fakeDaemon(base);
    const { rerender } = renderScreen(base, client);
    await fireEvent.click(row("one"));
    await fireEvent.input(box(), { target: { value: "Words." } });
    await rerender({ review: decide(base, "one", "drop", 4) });
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    expect(screen.getByRole("button", { name: "Save with Drop it" })).toBeTruthy();
    await rerender({ review: decide(decide(base, "one", "drop", 4), "one", "rework", 5, "Stored.") });
    await fireEvent.input(box(), { target: { value: "Words, again." } });
    // The prompt was for Drop it: it does not authorise Rework.
    expect(screen.queryByRole("button", { name: "Save with Rework" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    expect(calls).toEqual([]);
    expect(screen.getByRole("button", { name: "Save with Rework" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(document.activeElement).toBe(box());
  });
});

describe("review round 2 fixes", () => {
  afterEach(() => history.replaceState(null, "", "/"));

  it("does not roll back a change accepted while the second read was in flight", async () => {
    const { decided, cleared, shell } = await clearWhileReading();
    // The first read is older than the clear, so the page reads again; the owner decides again before that read ends.
    shell.reads[0]!(decided);
    await waitFor(() => expect(shell.reads).toHaveLength(2));
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(shell.writes).toHaveLength(2));
    shell.writes[1]!(answerFor(decide(cleared, "one", "ship", 5)));
    await waitFor(() => expect(count("decided")).toBe("1"));
    shell.reads[1]!(cleared);
    await waitFor(() => expect(shell.reads).toHaveLength(3));
    expect(count("decided")).toBe("1");
  });

  it("keeps a draft begun under a newer decision when an older save settles", async () => {
    const base = stored();
    const shell = heldShell(base);
    await openShell(shell, base);
    await fireEvent.click(action("Ship it"));
    await waitFor(() => expect(shell.writes).toHaveLength(1));
    // Another tab changes the action to Drop; this tab shows it before its own save answers.
    shell.serve(decide(decide(base, "one", "ship", 3), "one", "drop", 4));
    shell.wake();
    await waitFor(() => expect(within(row("one")).getByText("Drop it")).toBeTruthy());
    const box = screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement;
    await fireEvent.input(box, { target: { value: "Under drop." } });
    shell.hold();
    shell.writes[0]!(answerFor(decide(base, "one", "ship", 3)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    // The draft began under Drop it, the decision still is Drop it: no confirmation.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(vi.mocked(shell.client.applyDecision).mock.calls.at(-1)![2]).toMatchObject({ type: "change", actionId: "drop", comment: "Under drop." });
  });
});

describe("review round 3 fixes", () => {
  afterEach(() => history.replaceState(null, "", "/"));

  it("keeps a draft begun after a save was sent under the decision shown then, when that save settles", async () => {
    const base = decide(stored(), "one", "ship", 3);
    const shell = heldShell(base);
    await openShell(shell, base);
    await fireEvent.click(row("one"));
    await fireEvent.click(action("Drop it"));
    await waitFor(() => expect(shell.writes).toHaveLength(1));
    // Another tab sets Rework (with a comment, which the page shows) before this tab's Drop save answers.
    shell.serve(decide(base, "one", "rework", 4, "Rework words."));
    shell.wake();
    await waitFor(() => expect(within(row("one")).getByText("Rework")).toBeTruthy());
    const box = screen.getByRole("textbox", { name: "Comment for the agent" }) as HTMLTextAreaElement;
    await fireEvent.input(box, { target: { value: "Written under rework." } });
    // The Drop save wins on the daemon; the page then shows Drop with the blank comment the save sent.
    shell.serve(decide(base, "one", "drop", 5));
    shell.wake();
    shell.writes[0]!(answerFor(decide(base, "one", "drop", 5)));
    await waitFor(() => expect(within(row("one")).getByText("Drop it")).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    // The words were written for Rework: saving them under Drop asks first.
    expect(screen.getByRole("alert").textContent).toContain("started while the decision was Rework");
  });

  it("does not ask about a change this tab made when the draft was begun while that save was in flight", async () => {
    const base = decide(stored(), "one", "ship", 3);
    const { client, calls } = fakeDaemon(base);
    renderScreen(base, client);
    await fireEvent.click(row("one"));
    const apply = vi.mocked(client.applyDecision).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(client.applyDecision).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return apply(...args);
    });
    await fireEvent.click(action("Drop it"));
    await fireEvent.input(screen.getByRole("textbox", { name: "Comment for the agent" }), { target: { value: "Typed during the save." } });
    release();
    await waitFor(() => expect(within(row("one")).getByText("Drop it")).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(calls.at(-1)).toEqual({ type: "change", itemId: "one", actionId: "drop", comment: "Typed during the save." }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
