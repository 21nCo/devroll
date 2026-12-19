import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, reduceReviewDecisions, type ReviewDecisionItem, type ReviewDecisions, type ReviewRequest } from "diffpanel";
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
    expect(box().value).toBe("");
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
