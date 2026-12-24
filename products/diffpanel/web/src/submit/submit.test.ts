import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, reduceReviewDecisions, type ReviewDecisionItem, type ReviewDecisionOperation, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError, createReviewClient, type DecisionChange, type DecisionClient, type ReviewChange, type ReviewClient, type ReviewEvent,
  type ReviewProgress, type StoredReview,
} from "../lib/api";
import { reviewPath } from "../lib/route";
import Shell from "../shell/Shell.svelte";
import { restPlan } from "./model";
import SubmitActions from "./SubmitActions.svelte";

// Synthetic review only: the repository is public.
const CREATED = "2026-12-16T09:30:00.000Z";
const DECIDED = "2026-12-17T10:00:00.000Z";
const SNAPSHOT = "0".repeat(64);

function request(): ReviewRequest {
  const actions = [
    { id: "ship", kind: "accept" as const, label: "Ship it", outcome: "The sample change ships as proposed." },
    { id: "drop", kind: "reject" as const, label: "Drop it", outcome: "The sample change is dropped." },
    { id: "rework", kind: "custom" as const, label: "Rework", outcome: "The agent reworks the sample change." },
  ];
  const item = (id: string, extra: Partial<ReviewDecisionItem> = {}): ReviewDecisionItem => ({
    id, title: `Sample item ${id}`, group: "main", summary: `What sample item ${id} is about.`, actions,
    recommended: "ship", recommendationReason: "The sample is small.", comment: { requiredFor: ["rework"] }, basis: [],
    ...extra,
  });
  return {
    schema: "diffpanel.review/1", reviewId: "sample-review", revision: 2, title: "Sample review",
    ask: "Decide each sample item.", requestedBy: { agent: "sample-agent" }, createdAt: CREATED,
    groups: [{ id: "main", title: "Main group" }],
    items: [
      item("one"),
      item("two", { recommended: "drop" }),
      item("three"),
      item("four", { recommended: "rework" }),
      item("five"),
    ],
  };
}

/** A fake daemon: it applies changes with the same reducer the store uses and streams progress events. */
function fakeDaemon(options: { stale?: string[] } = {}) {
  const req = request();
  let current: StoredReview = {
    request: req, decisions: createReviewDecisions(req, SNAPSHOT, options.stale ?? []), progress: [], replies: [], cursor: 1,
  };
  const handlers: Parameters<ReviewClient["watch"]>[2][] = [];
  const changes: (DecisionChange | ReviewChange)[] = [];
  const operation = (change: DecisionChange | ReviewChange): ReviewDecisionOperation => {
    switch (change.type) {
      case "accept-rest": return { type: change.type, decidedAt: DECIDED };
      case "submit": return { type: change.type, submittedAt: DECIDED };
      case "reopen":
      case "clear": return change;
      default: return { ...change, decidedAt: DECIDED };
    }
  };
  const client: ReviewClient & DecisionClient = {
    listReviews: vi.fn(async () => []),
    getReview: vi.fn(async () => current),
    watch: vi.fn((_reviewId, _cursor, handler) => {
      handlers.push(handler);
      handler.onstatus("live");
      return () => undefined;
    }),
    applyDecision: vi.fn(async (_reviewId: string, revision: number, change: DecisionChange | ReviewChange) => {
      changes.push(change);
      if (revision !== current.request.revision) throw new ApiError(409, "Stale revision", "invalid_revision");
      const result = reduceReviewDecisions(current.request, current.decisions, operation(change));
      if (!result.ok) throw new ApiError(409, result.reason, result.reason.replaceAll("-", "_"));
      current = { ...current, decisions: result.decisions };
      return current.decisions;
    }),
  };
  const emit = (event: ReviewEvent) => {
    current = { ...current, cursor: event.sequence };
    for (const handler of handlers) handler.onevent(event);
  };
  return {
    client,
    changes,
    get current() { return current; },
    decide(itemId: string, actionId: string, comment?: string) {
      const result = reduceReviewDecisions(current.request, current.decisions, { type: "decide", itemId, actionId, comment, decidedAt: DECIDED });
      if (!result.ok) throw new Error(result.reason);
      current = { ...current, decisions: result.decisions };
    },
    progress(entry: ReviewProgress) {
      current = { ...current, progress: [...current.progress.filter((p) => p.itemId !== entry.itemId), entry] };
      emit({ kind: "progress", ...entry, sequence: current.cursor + 1, reviewId: current.request.reviewId, revision: current.request.revision, createdAt: DECIDED });
    },
  };
}

async function open(daemon: ReturnType<typeof fakeDaemon>) {
  render(Shell, { client: daemon.client });
  await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Sample review" })).toBeTruthy());
}

const restButton = () => screen.getByRole("button", { name: /^Accept the rest as recommended/ });
const submitButton = () => screen.getByRole("button", { name: /^Submit/ });
const popover = () => screen.getByRole("dialog", { name: "Accept the rest as recommended" });
const sheet = () => screen.getByRole("dialog", { name: /^Submit/ });
const decided = () => screen.getByTestId("progress").textContent;

/** Holds the daemon's next answer until the returned release runs. */
function holdNextAnswer(daemon: ReturnType<typeof fakeDaemon>) {
  let release: (() => void) | undefined;
  const apply = vi.mocked(daemon.client.applyDecision).getMockImplementation()!;
  vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => (release = resolve));
    return apply(...args);
  });
  return () => release?.();
}

beforeEach(() => history.replaceState(null, "", reviewPath("sample-review")));
afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

describe("accept the rest as recommended", () => {
  it("counts the open items it decides and names the stale items it skips", async () => {
    const daemon = fakeDaemon({ stale: ["three"] });
    daemon.decide("one", "drop");
    await open(daemon);
    // Two is open, three is stale, four's recommended action needs a comment, five is open.
    expect(screen.getByTestId("rest-count").textContent).toBe("2");
    await fireEvent.click(restButton());
    expect(restButton().getAttribute("aria-expanded")).toBe("true");
    expect(within(popover()).getByText(/^Decide 2 open items as recommended/)).toBeTruthy();
    const plan = within(popover()).getAllByRole("listitem").map((item) => item.textContent!.replace(/\s+/g, " ").trim());
    expect(plan.slice(0, 2)).toEqual(["1 × Drop it", "1 × Ship it"]);
    const skipped = screen.getByTestId("rest-skipped");
    expect(skipped.textContent).toContain("Leaves 2 items for you to decide");
    expect(within(skipped).getByText(/Sample item three/).textContent).toContain("stale");
    expect(within(skipped).getByText(/Sample item four/).textContent).toContain("needs a comment");
    expect(document.activeElement).toBe(within(popover()).getByRole("button", { name: "Accept 2" }));

    await fireEvent.click(within(popover()).getByRole("button", { name: "Accept 2" }));
    await waitFor(() => expect(decided()).toBe("3 of 5 decided"));
    expect(daemon.changes).toEqual([{ type: "accept-rest", confirmedItemIds: ["two", "five"] }]);
    expect(daemon.current.decisions.open).toEqual(["three", "four"]);
    expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull();
    // Nothing is left to accept, so focus moves on to Submit.
    expect(document.activeElement).toBe(submitButton());
    expect(screen.queryByTestId("rest-count")).toBeNull();
    expect((restButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it("matches the daemon's choice of items", () => {
    const daemon = fakeDaemon({ stale: ["five"] });
    daemon.decide("two", "ship");
    const planned = restPlan(daemon.current).itemIds;
    const result = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "accept-rest", decidedAt: DECIDED });
    if (!result.ok) throw new Error(result.reason);
    const accepted = result.decisions.decisions.filter((d) => d.via === "accept-rest").map((d) => d.itemId);
    expect(planned).toEqual(accepted);
    expect(planned).toEqual(["one", "three"]);
  });

  it("leaves focus alone when its answer arrives after the owner dismissed it", async () => {
    const daemon = fakeDaemon();
    await open(daemon);
    await fireEvent.click(restButton());
    let release!: () => void;
    const apply = vi.mocked(daemon.client.applyDecision).getMockImplementation()!;
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return apply(...args);
    });
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    const box = screen.getByRole("textbox", { name: "Comment for the agent" });
    await fireEvent.click(box);
    box.focus();
    expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull();
    release();
    await waitFor(() => expect(decided()).toBe("4 of 5 decided"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.activeElement).toBe(box);
  });

  it("closes on Escape and returns focus to its button", async () => {
    await open(fakeDaemon());
    await fireEvent.click(restButton());
    await fireEvent.keyDown(popover(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull());
    expect(document.activeElement).toBe(restButton());
  });
});

describe("submit", () => {
  it("lists the open and stale items and the summary line before submitting", async () => {
    const daemon = fakeDaemon({ stale: ["three"] });
    daemon.decide("one", "ship");
    daemon.decide("two", "drop");
    await open(daemon);
    expect(submitButton().textContent!.trim()).toBe("Submit 2");
    await fireEvent.click(submitButton());
    expect(within(sheet()).getByRole("heading", { name: "Submit 2 decisions" })).toBeTruthy();
    const listed = screen.getByTestId("submit-open");
    expect(listed.textContent).toContain("3 items stay open and undecided");
    // Nothing brings them back by itself: the owner reopens the review to decide them.
    expect(listed.textContent).toContain("reopen this review to decide them");
    expect(listed.textContent).not.toContain("next revision");
    expect(within(listed).getAllByRole("listitem").map((item) => item.textContent!.replace(/\s+/g, " ").trim()))
      .toEqual(["Sample item three · stale", "Sample item four", "Sample item five"]);
    expect(screen.getByTestId("summary").textContent).toBe("2 of 5 decided: 1 ship it, 1 drop it; 3 still open.");
    expect(document.activeElement).toBe(sheet());

    await fireEvent.click(within(sheet()).getByRole("button", { name: "Keep reviewing" }));
    expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull();
    expect(daemon.changes).toEqual([]);
    expect(document.activeElement).toBe(submitButton());
  });

  it("keeps keyboard focus inside the sheet when moving back from its top", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    expect(document.activeElement).toBe(sheet());
    await fireEvent.keyDown(sheet(), { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(within(sheet()).getByRole("button", { name: "Submit" }));
    await fireEvent.keyDown(sheet(), { key: "Tab" });
    expect(document.activeElement).toBe(within(sheet()).getByRole("button", { name: "Keep reviewing" }));
  });

  it("lists decided items that have gone stale since", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    const rechecked = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "recheck", freshness: { stale: ["one"], current: [] } });
    if (!rechecked.ok) throw new Error(rechecked.reason);
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, decisions: rechecked.decisions });
    await open(daemon);
    await fireEvent.click(submitButton());
    const stale = screen.getByTestId("submit-stale");
    expect(stale.textContent).toContain("1 decided item is stale");
    expect(within(stale).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Sample item one"]);
  });

  it("makes the page behind the sheet inert while it is open", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    const app = screen.getByRole("main").closest("body > *") as HTMLElement;
    expect(app.inert).toBe(true);
    expect(sheet().closest("body > *")).not.toBe(app);
    await fireEvent.keyDown(sheet(), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull();
    expect(app.inert).toBe(false);
    expect(document.activeElement).toBe(submitButton());
  });

  it("closes the sheet when the decisions under it are all cleared", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    const cleared = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "clear", itemId: "one" });
    if (!cleared.ok) throw new Error(cleared.reason);
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, decisions: cleared.decisions, cursor: 5 });
    daemon.progress({ itemId: "two", status: "working", note: null });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull());
    expect(daemon.changes).toEqual([]);
  });

  it("clears a failed save's message when the confirmation is dismissed", async () => {
    const daemon = fakeDaemon();
    await open(daemon);
    await fireEvent.click(restButton());
    vi.mocked(daemon.client.applyDecision).mockRejectedValueOnce(new Error("network down"));
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    await waitFor(() => expect(within(popover()).getByRole("alert").textContent).toContain("Could not save: network down"));
    await fireEvent.click(within(popover()).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).toBeNull();

    // The same holds when a click outside dismisses it.
    await fireEvent.click(restButton());
    vi.mocked(daemon.client.applyDecision).mockRejectedValueOnce(new Error("network down"));
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    await waitFor(() => expect(within(popover()).getByRole("alert")).toBeTruthy());
    await fireEvent.click(screen.getByRole("heading", { level: 1, name: "Sample review" }));
    expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("cannot submit before anything is decided", async () => {
    await open(fakeDaemon());
    expect((submitButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the submitted review read-only with the summary line", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.getByTestId("submitted-view")).toBeTruthy());
    expect(daemon.changes).toEqual([{ type: "submit", confirmedDecisions: [{ itemId: "one", actionId: "ship", decidedAt: DECIDED }] }]);
    expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull();
    expect(screen.getByTestId("submitted-summary").textContent).toBe("1 of 5 decided: 1 ship it; 4 still open.");
    const done = screen.getByTestId("submitted-view");
    expect(within(done).getByText("1 Ship it")).toBeTruthy();
    expect(done.querySelector('[data-submitted-item="one"]')!.textContent).toContain("Sample item one");
    // Read-only: no decision buttons work, and the review actions are gone apart from Reopen.
    for (const button of within(screen.getByRole("group", { name: /^Decision for/ })).getAllByRole("button")) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
    expect(screen.queryByRole("button", { name: /^Accept the rest/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Submit/ })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Reopen" }));
  });

  it("reloads and explains when the review changed before the submit", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    vi.mocked(daemon.client.applyDecision).mockRejectedValueOnce(new ApiError(409, "Stale revision", "invalid_revision"));
    const loads = vi.mocked(daemon.client.getReview).mock.calls.length;
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(within(sheet()).getByRole("alert").textContent).toContain("The review changed before this was saved"));
    await waitFor(() => expect(vi.mocked(daemon.client.getReview).mock.calls.length).toBeGreaterThan(loads));
  });

  it("keeps the explanation when a new revision closes the sheet after a refused submit", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    // The agent published revision 3 before the submit arrived.
    const next = { ...daemon.current, request: { ...daemon.current.request, revision: 3 } };
    next.decisions = createReviewDecisions(next.request, SNAPSHOT);
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async () => {
      vi.mocked(daemon.client.getReview).mockResolvedValue(next);
      throw new ApiError(409, "Stale revision", "invalid_revision");
    });
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull());
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
    expect(screen.queryByTestId("submitted-view")).toBeNull();
  });
});

describe("refusals that race a reload", () => {
  it("keeps the refusal visible when another tab submitted first", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    // Another tab submitted the review before this tab's submit arrived.
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async () => {
      const result = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "submit", submittedAt: DECIDED });
      if (!result.ok) throw new Error(result.reason);
      vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, decisions: result.decisions });
      throw new ApiError(409, "Already submitted", "review_submitted");
    });
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.getByTestId("submitted-view")).toBeTruthy());
    expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
  });

  it("still explains a refused submit when the new revision lands first", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    let refuse!: () => void;
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(() => new Promise((_resolve, reject) => {
      refuse = () => reject(new ApiError(409, "Stale revision", "invalid_revision"));
    }));
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(refuse).toBeTypeOf("function"));
    // The agent's revision 3 arrives through the stream and closes the sheet before the refusal comes back.
    const next = { ...daemon.current, request: { ...daemon.current.request, revision: 3 } };
    next.decisions = createReviewDecisions(next.request, SNAPSHOT);
    vi.mocked(daemon.client.getReview).mockResolvedValue(next);
    daemon.progress({ itemId: "two", status: "working", note: null });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull());
    refuse();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved"));
  });

  it("does not show an earlier request's refusal in a confirmation opened again", async () => {
    const daemon = fakeDaemon();
    await open(daemon);
    await fireEvent.click(restButton());
    let refuse!: () => void;
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(() => new Promise((_resolve, reject) => {
      refuse = () => reject(new Error("network down"));
    }));
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    await fireEvent.click(within(popover()).getByRole("button", { name: "Cancel" }));
    await fireEvent.click(restButton());
    refuse();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(popover()).toBeTruthy();
  });
});

describe("reopen", () => {
  it("returns a submitted review to open decisions", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Reopen" })).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(screen.queryByTestId("submitted-view")).toBeNull());
    expect(daemon.changes).toEqual([{ type: "submit", confirmedDecisions: [{ itemId: "one", actionId: "ship", decidedAt: DECIDED }] }, { type: "reopen" }]);
    expect(daemon.current.decisions.state).toBe("open");
    await waitFor(() => expect(document.activeElement).toBe(submitButton()));
    expect(within(screen.getByRole("group", { name: /^Decision for/ })).getAllByRole("button")
      .every((button) => !(button as HTMLButtonElement).disabled)).toBe(true);
  });
});

describe("progress in the submitted view", () => {
  it("updates the chips and notes from streamed progress events", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    daemon.decide("two", "drop");
    await open(daemon);
    await fireEvent.click(submitButton());
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.getByTestId("submitted-view")).toBeTruthy());
    expect(screen.queryByTestId("progress-one")).toBeNull();

    daemon.progress({ itemId: "one", status: "working", note: null });
    await waitFor(() => expect(screen.getByTestId("progress-one").textContent!.trim()).toBe("Working"));
    expect(screen.getByTestId("progress-one").classList).toContain("info");

    daemon.progress({ itemId: "one", status: "applied", note: "Shipped in the sample branch." });
    await waitFor(() => expect(screen.getByTestId("progress-one").textContent!.trim()).toBe("Applied"));
    expect(screen.getByTestId("progress-one").classList).toContain("ok");
    const row = screen.getByTestId("submitted-view").querySelector('[data-submitted-item="one"]')!;
    expect(row.textContent).toContain("Shipped in the sample branch.");
    expect(screen.queryByTestId("progress-two")).toBeNull();
  });
});

describe("pinned header", () => {
  it("pins the item list under the bar's rendered height when its actions wrap", async () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: () => void) { observers.push(() => this.callback()); }
      observe() {}
      disconnect() {}
    });
    try {
      await open(fakeDaemon());
      const bar = screen.getByTestId("progress").closest<HTMLElement>(".bar")!;
      Object.defineProperty(bar, "offsetHeight", { configurable: true, value: 104 });
      for (const notify of observers) notify();
      await waitFor(() => expect(document.querySelector("main")!.style.getPropertyValue("--dp-bar-height")).toBe("104px"));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("JSON drawer", () => {
  it("shows the current decisions and the request", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    const drawer = screen.getByRole("complementary", { name: "JSON" });
    const shown = () => JSON.parse(within(drawer).getByTestId("json").textContent!);
    expect(shown()).toEqual(daemon.current.decisions);
    expect(document.activeElement).toBe(within(drawer).getByRole("button", { name: "Close JSON" }));

    // It follows the decisions as they change (Accept the rest closes it, so it is opened again).
    await fireEvent.click(restButton());
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    await waitFor(() => expect(decided()).toBe("4 of 5 decided"));
    // A click focuses the button it lands on in a browser; jsdom needs it done by hand.
    screen.getByRole("button", { name: "JSON" }).focus();
    await fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    const reopened = screen.getByRole("complementary", { name: "JSON" });
    expect(JSON.parse(within(reopened).getByTestId("json").textContent!)).toEqual(daemon.current.decisions);

    await fireEvent.click(within(reopened).getByRole("button", { name: "Request" }));
    expect(within(reopened).getByRole("button", { name: "Request" }).getAttribute("aria-pressed")).toBe("true");
    expect(JSON.parse(within(reopened).getByTestId("json").textContent!)).toEqual(request());

    within(reopened).getByRole("button", { name: "Close JSON" }).focus();
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "JSON" })).toBeNull();
    // Focus returns to the JSON button, which opened the drawer.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "JSON" })));
  });

  it("leaves focus where the owner moved it when the drawer closes", async () => {
    await open(fakeDaemon());
    screen.getByRole("button", { name: "JSON" }).focus();
    await fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    const box = screen.getByRole("textbox", { name: "Comment for the agent" });
    box.focus();
    await fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "JSON" })).toBeNull();
    expect(document.activeElement).toBe(box);
  });

  it("closes when the Accept-the-rest confirmation opens, so it cannot cover it", async () => {
    await open(fakeDaemon());
    await fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    await fireEvent.click(restButton());
    expect(screen.queryByRole("complementary", { name: "JSON" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(within(popover()).getByRole("button", { name: /^Accept/ })));
  });

});

describe("review client", () => {
  it("posts review changes and leaves the basis check out of the decisions", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    const submitted = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "submit", submittedAt: DECIDED });
    if (!submitted.ok) throw new Error(submitted.reason);
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ...submitted.decisions, basisCheck: { newlyStale: [], items: [] } }), { status: 200 }));
    const client = createReviewClient(fetcher as unknown as typeof fetch, () => { throw new Error("no stream in this test"); });
    expect(await client.applyDecision("sample-review", 2, { type: "submit" })).toEqual(submitted.decisions);
    expect(fetcher).toHaveBeenCalledWith("/api/reviews/sample-review/submit", expect.objectContaining({ method: "POST", body: JSON.stringify({ revision: 2 }) }));
  });

  it("serializes confirmed item plans and confirmed decisions on review actions", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    const submitted = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "submit", submittedAt: DECIDED });
    if (!submitted.ok) throw new Error(submitted.reason);
    const fetcher = vi.fn(async () => new Response(JSON.stringify(submitted.decisions), { status: 200 }));
    const client = createReviewClient(fetcher as unknown as typeof fetch, () => { throw new Error("no stream in this test"); });

    await client.applyDecision("sample-review", 2, { type: "accept-rest", confirmedItemIds: ["two", "three"] });
    expect(fetcher).toHaveBeenLastCalledWith("/api/reviews/sample-review/accept-rest-confirmed", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ revision: 2, confirmedItemIds: ["two", "three"] }),
    }));

    const confirmedDecisions = [{ itemId: "one", actionId: "ship", decidedAt: DECIDED }];
    await client.applyDecision("sample-review", 2, { type: "submit", confirmedDecisions });
    expect(fetcher).toHaveBeenLastCalledWith("/api/reviews/sample-review/submit-confirmed", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ revision: 2, confirmedDecisions }),
    }));
  });
});

/** This tab's Submit is still unanswered when another tab's submit streams in; `refuse` answers it. */
async function submittedElsewhereFirst() {
  const daemon = fakeDaemon();
  daemon.decide("one", "ship");
  await open(daemon);
  await fireEvent.click(submitButton());
  let refuse!: () => void;
  vi.mocked(daemon.client.applyDecision).mockImplementationOnce(() => new Promise((_resolve, reject) => {
    refuse = () => reject(new ApiError(409, "Already submitted", "review_submitted"));
  }));
  await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
  await waitFor(() => expect(refuse).toBeTypeOf("function"));
  const result = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "submit", submittedAt: DECIDED });
  if (!result.ok) throw new Error(result.reason);
  vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, decisions: result.decisions, cursor: 3 });
  daemon.progress({ itemId: "two", status: "working", note: null });
  await waitFor(() => expect(screen.getByTestId("submitted-view")).toBeTruthy());
  return { daemon, refuse };
}

describe("confirmed plans, refusal timing and confirmation focus", () => {
  it("closes Accept the rest on plan_changed, reloads, keeps the refusal and accepts the reconfirmed plan", async () => {
    const daemon = fakeDaemon({ stale: ["three"] });
    daemon.decide("one", "drop");
    await open(daemon);
    await fireEvent.click(restButton());
    expect(screen.getByTestId("rest-count").textContent).toBe("2");

    // Another tab cleared item "one" before the request arrived at the daemon.
    const cleared = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "clear", itemId: "one" });
    if (!cleared.ok) throw new Error(cleared.reason);
    const reloaded = { ...daemon.current, decisions: cleared.decisions, cursor: 3 };
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async (_reviewId, _revision, change) => {
      daemon.changes.push(change);
      vi.mocked(daemon.client.getReview).mockResolvedValue(reloaded);
      throw new ApiError(409, "Plan changed", "plan_changed");
    });

    await fireEvent.click(within(popover()).getByRole("button", { name: "Accept 2" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull());
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
    await waitFor(() => expect(screen.getByTestId("rest-count").textContent).toBe("3"));
    expect(document.activeElement).toBe(restButton());
    expect(daemon.changes).toEqual([{ type: "accept-rest", confirmedItemIds: ["two", "five"] }]);

    // Reopening clears the alert and confirms the updated 3-item plan.
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async (_reviewId, _revision, change) => {
      daemon.changes.push(change);
      const result = reduceReviewDecisions(reloaded.request, reloaded.decisions, {
        type: "accept-rest",
        decidedAt: DECIDED,
        ...(change.type === "accept-rest" && change.confirmedItemIds ? { confirmedItemIds: change.confirmedItemIds } : {}),
      });
      if (!result.ok) throw new ApiError(409, result.reason, result.reason.replaceAll("-", "_"));
      const after = { ...reloaded, decisions: result.decisions, cursor: 4 };
      vi.mocked(daemon.client.getReview).mockResolvedValue(after);
      return result.decisions;
    });
    await fireEvent.click(restButton());
    expect(screen.queryByRole("alert")).toBeNull();
    await fireEvent.click(within(popover()).getByRole("button", { name: "Accept 3" }));
    await waitFor(() => expect(decided()).toBe("3 of 5 decided"));
    expect(daemon.changes.at(-1)).toEqual({ type: "accept-rest", confirmedItemIds: ["one", "two", "five"] });
  });

  it("closes Submit on decisions_changed, reloads, keeps the refusal and submits after reconfirmation", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    daemon.decide("two", "drop");
    await open(daemon);
    await fireEvent.click(submitButton());

    const cleared = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "clear", itemId: "two" });
    if (!cleared.ok) throw new Error(cleared.reason);
    const reloaded = { ...daemon.current, decisions: cleared.decisions, cursor: 3 };
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async (_reviewId, _revision, change) => {
      daemon.changes.push(change);
      vi.mocked(daemon.client.getReview).mockResolvedValue(reloaded);
      throw new ApiError(409, "Decisions changed", "decisions_changed");
    });

    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull());
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
    await waitFor(() => expect(submitButton().textContent!.trim()).toBe("Submit 1"));
    expect(document.activeElement).toBe(submitButton());

    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async (_reviewId, _revision, change) => {
      daemon.changes.push(change);
      const result = reduceReviewDecisions(reloaded.request, reloaded.decisions, {
        type: "submit",
        submittedAt: DECIDED,
        ...(change.type === "submit" && change.confirmedDecisions ? { confirmedDecisions: change.confirmedDecisions } : {}),
      });
      if (!result.ok) throw new ApiError(409, result.reason, result.reason.replaceAll("-", "_"));
      const after = { ...reloaded, decisions: result.decisions, cursor: 4 };
      vi.mocked(daemon.client.getReview).mockResolvedValue(after);
      return result.decisions;
    });
    await fireEvent.click(submitButton());
    expect(screen.queryByRole("alert")).toBeNull();
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.getByTestId("submitted-view")).toBeTruthy());
    expect(daemon.changes.at(-1)).toEqual({
      type: "submit",
      confirmedDecisions: [{ itemId: "one", actionId: "ship", decidedAt: DECIDED }],
    });
  });

  it("closes Submit on no_decisions, keeps the refusal and disables Submit after reload", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());

    const cleared = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "clear", itemId: "one" });
    if (!cleared.ok) throw new Error(cleared.reason);
    const reloaded = { ...daemon.current, decisions: cleared.decisions, cursor: 3 };
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async () => {
      vi.mocked(daemon.client.getReview).mockResolvedValue(reloaded);
      throw new ApiError(409, "No decisions", "no_decisions");
    });

    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull());
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
    await waitFor(() => expect((submitButton() as HTMLButtonElement).disabled).toBe(true));
  });

  it.each([
    ["keeps focus on it", false],
    ["drops focus to the page", true],
  ])("moves focus to an enabled action when the reload after no_decisions disables the restored Submit opener and the browser %s", async (_case, blurOnDisable) => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    const cleared = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "clear", itemId: "one" });
    if (!cleared.ok) throw new Error(cleared.reason);
    // The reload answers only after the sheet closed and focus went back to the still-enabled Submit button.
    let answer!: (review: StoredReview) => void;
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async () => {
      vi.mocked(daemon.client.getReview).mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      throw new ApiError(409, "No decisions", "no_decisions");
    });
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull());
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    await waitFor(() => expect(document.activeElement).toBe(submitButton()));
    const opener = submitButton() as HTMLButtonElement;
    if (blurOnDisable) {
      // Some browsers drop focus to the page as soon as the focused control is disabled.
      const native = Object.getOwnPropertyDescriptor(HTMLButtonElement.prototype, "disabled")!;
      Object.defineProperty(opener, "disabled", {
        configurable: true,
        get() { return native.get!.call(this); },
        set(value: boolean) {
          if (value) opener.blur();
          native.set!.call(this, value);
        },
      });
    }
    answer({ ...daemon.current, decisions: cleared.decisions, cursor: 3 });
    await waitFor(() => expect(opener.disabled).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(restButton()));
    expect((restButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps the Accept-the-rest opener for the new revision when an older plan_changed answer lands during the catch-up", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(restButton());
    let refuse!: () => void;
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(() => new Promise((_resolve, reject) => {
      refuse = () => reject(new ApiError(409, "Plan changed", "plan_changed"));
    }));
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    await waitFor(() => expect(refuse).toBeTypeOf("function"));

    // The list shows revision 3 while its review is still loading: the popover closes for the catch-up.
    const nextReq = { ...daemon.current.request, revision: 3 };
    const nextDecisions = reduceReviewDecisions(nextReq, createReviewDecisions(nextReq, SNAPSHOT), {
      type: "decide", itemId: "one", actionId: "ship", decidedAt: DECIDED,
    });
    if (!nextDecisions.ok) throw new Error(nextDecisions.reason);
    let finish!: (review: StoredReview) => void;
    vi.mocked(daemon.client.getReview).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    vi.mocked(daemon.client.listReviews).mockResolvedValue([{
      reviewId: nextReq.reviewId, revision: 3, title: nextReq.title, state: "open", createdAt: CREATED, submittedAt: null,
      url: "http://127.0.0.1:1/r/sample-review", apiUrl: "http://127.0.0.1:1/api/reviews/sample-review",
    }]);
    window.dispatchEvent(new Event("focus"));
    await screen.findByText("Loading the newer review revision…");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull());

    // The old request's refusal arrives before the new revision has loaded.
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, request: nextReq, decisions: nextDecisions.decisions, cursor: 5 });
    refuse();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved"));
    finish({ ...daemon.current, request: nextReq, decisions: nextDecisions.decisions, cursor: 5 });
    await waitFor(() => expect(screen.queryByText("Loading the newer review revision…")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(restButton()));
  });

  it("closes the Submit sheet with the refusal when another tab edits a decision's comment while it is open", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    // Another tab edits the comment on the same action: the sheet's text would not change.
    const edited = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, {
      type: "change", itemId: "one", actionId: "ship", comment: "A sample note from another tab.", decidedAt: "2026-12-17T11:00:00.000Z",
    });
    if (!edited.ok) throw new Error(edited.reason);
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, decisions: edited.decisions, cursor: 3 });
    daemon.progress({ itemId: "two", status: "working", note: null });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull());
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
    expect(document.activeElement).toBe(submitButton());
    expect(daemon.changes).toEqual([]);

    // Reopened, the sheet confirms the edited decision.
    await fireEvent.click(submitButton());
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(daemon.changes.at(-1)?.type).toBe("submit"));
    expect(daemon.changes.at(-1)).toMatchObject({ confirmedDecisions: [{ itemId: "one", actionId: "ship", decidedAt: "2026-12-17T11:00:00.000Z" }] });
  });

  it("closes Accept the rest with the refusal when another tab changes its plan while it is open, even if the change is undone", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(restButton());
    expect(restPlan(daemon.current).itemIds).toEqual(["two", "three", "five"]);
    const original = { ...daemon.current };
    // Another tab decides three, then clears it again before the owner clicks.
    const decided = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, {
      type: "decide", itemId: "three", actionId: "ship", decidedAt: "2026-12-17T11:00:00.000Z",
    });
    if (!decided.ok) throw new Error(decided.reason);
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, decisions: decided.decisions, cursor: 3 });
    daemon.progress({ itemId: "two", status: "working", note: null });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull());
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
    expect(document.activeElement).toBe(restButton());
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...original, cursor: 4 });
    daemon.progress({ itemId: "three", status: "working", note: null });
    await waitFor(() => expect(screen.getByTestId("rest-count").textContent).toBe("3"));
    expect(daemon.changes).toEqual([]);

    // Reopened, the popover confirms the plan that is there now.
    await fireEvent.click(restButton());
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    await waitFor(() => expect(daemon.changes.at(-1)?.type).toBe("accept-rest"));
    expect(daemon.changes.at(-1)).toEqual({ type: "accept-rest", confirmedItemIds: ["two", "three", "five"] });
  });

  it("keeps another tab's submit refusal when its reload fails once and a retry shows the review submitted", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    const result = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "submit", submittedAt: DECIDED });
    if (!result.ok) throw new Error(result.reason);
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async () => {
      vi.mocked(daemon.client.getReview)
        .mockRejectedValueOnce(new Error("Sample network failure"))
        .mockResolvedValue({ ...daemon.current, decisions: result.decisions, cursor: 3 });
      throw new ApiError(409, "Already submitted", "review_submitted");
    });
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.getByTestId("submitted-view")).toBeTruthy(), { timeout: 5_000 });
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
  });

  it("keeps another tab's submit refusal through an earlier load that still shows the review open", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    const openSnapshot = { ...daemon.current, cursor: 2 };
    // A load starts before this tab's Submit and answers late with the review still open.
    let answerEarlier!: (review: StoredReview) => void;
    vi.mocked(daemon.client.getReview).mockImplementationOnce(() => new Promise((resolve) => (answerEarlier = resolve)));
    daemon.progress({ itemId: "two", status: "working", note: null });
    await waitFor(() => expect(answerEarlier).toBeTypeOf("function"));
    const result = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "submit", submittedAt: DECIDED });
    if (!result.ok) throw new Error(result.reason);
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async () => {
      vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, decisions: result.decisions, cursor: 3 });
      throw new ApiError(409, "Already submitted", "review_submitted");
    });
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved"));
    answerEarlier(openSnapshot);
    await waitFor(() => expect(screen.getByTestId("submitted-view")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
  });

  it("shows another tab's submit refusal when the submitted state streams in first and clears it on a later reopen", async () => {
    const { daemon, refuse } = await submittedElsewhereFirst();
    refuse();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved"));
    // Another tab reopens later: the old refusal no longer applies.
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, cursor: 4 });
    daemon.progress({ itemId: "three", status: "working", note: null });
    await waitFor(() => expect(screen.queryByTestId("submitted-view")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the refusal when another tab reopens before its reload reads the review", async () => {
    const { daemon, refuse } = await submittedElsewhereFirst();
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, cursor: 4 });
    refuse();
    await waitFor(() => expect(screen.queryByTestId("submitted-view")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
  });

  it("explains a revision refusal whose reload shows the review submitted elsewhere", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    // The agent published revision 3 and another tab submitted it: the daemon refuses on the revision first.
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async () => {
      const req = { ...daemon.current.request, revision: 3 };
      const decidedOne = reduceReviewDecisions(req, createReviewDecisions(req, SNAPSHOT), { type: "decide", itemId: "one", actionId: "ship", decidedAt: DECIDED });
      if (!decidedOne.ok) throw new Error(decidedOne.reason);
      const done = reduceReviewDecisions(req, decidedOne.decisions, { type: "submit", submittedAt: DECIDED });
      if (!done.ok) throw new Error(done.reason);
      vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, request: req, decisions: done.decisions, cursor: 3 });
      throw new ApiError(409, "Stale revision", "invalid_revision");
    });
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.getByTestId("submitted-view")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved");
  });

  it("drops a refusal whose reload shows no state change, so a later submit elsewhere clears it", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    // Another tab submitted and reopened before this tab's reload: the reload still shows the review open.
    vi.mocked(daemon.client.applyDecision).mockRejectedValueOnce(new ApiError(409, "Already submitted", "review_submitted"));
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("The review changed before this was saved"));
    await waitFor(() => expect(vi.mocked(daemon.client.getReview).mock.calls.length).toBeGreaterThan(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const result = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "submit", submittedAt: DECIDED });
    if (!result.ok) throw new Error(result.reason);
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, decisions: result.decisions, cursor: 3 });
    daemon.progress({ itemId: "two", status: "working", note: null });
    await waitFor(() => expect(screen.getByTestId("submitted-view")).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops a revision refusal once another tab later submits", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(submitButton());
    vi.mocked(daemon.client.applyDecision).mockRejectedValueOnce(new ApiError(409, "Stale revision", "invalid_revision"));
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(within(sheet()).getByRole("alert")).toBeTruthy());
    // The reload kept the review open; much later another tab submits it.
    const result = reduceReviewDecisions(daemon.current.request, daemon.current.decisions, { type: "submit", submittedAt: DECIDED });
    if (!result.ok) throw new Error(result.reason);
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, decisions: result.decisions, cursor: 3 });
    daemon.progress({ itemId: "two", status: "working", note: null });
    await waitFor(() => expect(screen.getByTestId("submitted-view")).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("closes a successful Accept-the-rest confirmation without a refusal when a newer plan arrives first", async () => {
    const daemon = fakeDaemon();
    const review = daemon.current;
    let deliver!: () => void;
    const delayed = new Promise<void>((resolve) => { deliver = resolve; });
    const apply = vi.mocked(daemon.client.applyDecision).getMockImplementation()!;
    vi.mocked(daemon.client.applyDecision).mockImplementationOnce(async (...args) => {
      const answer = await apply(...args);
      await delayed;
      return answer;
    });
    const { rerender } = render(SubmitActions, {
      review, client: daemon.client, json: false, onjson: () => undefined,
      onupdate: () => undefined, onreload: () => undefined,
    });
    await fireEvent.click(restButton());
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    await waitFor(() => expect(daemon.changes).toHaveLength(1));

    // The write committed, then another tab cleared an item before the original answer arrived.
    const accepted = daemon.current;
    const cleared = reduceReviewDecisions(accepted.request, accepted.decisions, { type: "clear", itemId: "one" });
    if (!cleared.ok) throw new Error(cleared.reason);
    await rerender({ review: { ...accepted, decisions: cleared.decisions } });
    expect(popover()).toBeTruthy();
    deliver();

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull());
    expect(screen.getByTestId("rest-count").textContent).toBe("1");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not pull focus back from another control when a delayed Accept-the-rest succeeds", async () => {
    const daemon = fakeDaemon();
    await open(daemon);
    await fireEvent.click(restButton());
    const release = holdNextAnswer(daemon);
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    const elsewhere = screen.getByRole("button", { name: "JSON" });
    elsewhere.focus();
    release();

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull());
    // Let any focus move that follows the closing render happen before checking.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.activeElement).toBe(elsewhere);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a reopened Accept-the-rest popover open when an earlier delayed answer arrives", async () => {
    const daemon = fakeDaemon();
    await open(daemon);
    await fireEvent.click(restButton());
    const release = holdNextAnswer(daemon);
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    await fireEvent.click(within(popover()).getByRole("button", { name: "Cancel" }));
    await fireEvent.click(restButton());
    // A concurrent snapshot leaves items open so the reopened popover stays valid when the old answer settles.
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, cursor: 3 });
    daemon.progress({ itemId: "one", status: "working", note: null });
    await waitFor(() => expect(vi.mocked(daemon.client.getReview).mock.calls.length).toBeGreaterThan(1));
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(popover()).toBeTruthy();
  });

  it("does not close a Submit sheet opened after a remote reopen when an earlier delayed Submit answer settles", async () => {
    const req = request();
    const initial = reduceReviewDecisions(req, createReviewDecisions(req, SNAPSHOT), { type: "decide", itemId: "one", actionId: "ship", decidedAt: DECIDED });
    if (!initial.ok) throw new Error(initial.reason);
    const submitted = reduceReviewDecisions(req, initial.decisions, { type: "submit", submittedAt: DECIDED });
    if (!submitted.ok) throw new Error(submitted.reason);
    const review: StoredReview = { request: req, decisions: initial.decisions, progress: [], replies: [], cursor: 1 };
    let finishFirst!: () => void;
    const applyDecision = vi.fn(async () => {
      await new Promise<void>((resolve) => (finishFirst = resolve));
      return submitted.decisions;
    });
    const onupdate = vi.fn();
    render(SubmitActions, {
      review,
      client: { applyDecision },
      json: false,
      onjson: () => undefined,
      onupdate,
      onreload: () => undefined,
    });

    await fireEvent.click(submitButton());
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(finishFirst).toBeTypeOf("function"));
    // Owner dismisses the first sheet while its answer is still delayed.
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Keep reviewing" }));
    expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull();

    // Even when the delayed answer returns (e.g. after a remote Reopen left the review open), it does not move focus
    // away or close a newly opened Submit sheet.
    const box = document.createElement("button");
    box.textContent = "Other control";
    document.body.append(box);
    box.focus();
    try {
      finishFirst();
      await waitFor(() => expect(onupdate).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(document.activeElement).toBe(box);
      // Opening a fresh Submit sheet afterwards works cleanly.
      await fireEvent.click(submitButton());
      expect(sheet()).toBeTruthy();
    } finally {
      box.remove();
    }
  });

  it("restores focus to the Accept-the-rest opener when a new revision closes the popover and both buttons are enabled", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(restButton());
    expect(document.activeElement).toBe(within(popover()).getByRole("button", { name: /^Accept/ }));

    // Revision 3 still has open recommended items AND decided items, so both Submit and Accept the rest are enabled.
    const nextReq = { ...daemon.current.request, revision: 3 };
    const nextDecisions = reduceReviewDecisions(nextReq, createReviewDecisions(nextReq, SNAPSHOT), {
      type: "decide", itemId: "one", actionId: "ship", decidedAt: DECIDED,
    });
    if (!nextDecisions.ok) throw new Error(nextDecisions.reason);
    vi.mocked(daemon.client.getReview).mockResolvedValue({ ...daemon.current, request: nextReq, decisions: nextDecisions.decisions, cursor: 5 });
    daemon.progress({ itemId: "two", status: "working", note: null });

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(restButton()));
  });

  it("restores focus to Accept the rest when clicking outside the popover onto a non-focusable element", async () => {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    await open(daemon);
    await fireEvent.click(restButton());
    expect(document.activeElement).toBe(within(popover()).getByRole("button", { name: /^Accept/ }));

    await fireEvent.click(screen.getByRole("heading", { level: 1, name: "Sample review" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Accept the rest as recommended" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(restButton()));
  });
});

describe("a tab left open while an older daemon takes over", () => {
  /** A daemon that knows only the plain addresses: it ignores the confirmation, saves there, and answers 404 elsewhere. */
  async function openOnOlderDaemon() {
    const daemon = fakeDaemon();
    daemon.decide("one", "ship");
    const base = "/api/reviews/sample-review";
    const posts: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.split("?")[0] === "/api/reviews") return Response.json([]);
      if (url === base) return Response.json(daemon.current);
      const action = url.slice(base.length + 1);
      if (action === "recheck") return Response.json({ decisions: daemon.current.decisions, basisCheck: { items: [] } });
      posts.push(action);
      if (init?.method === "POST" && (action === "accept-rest" || action === "submit" || action === "decide")) {
        const { revision, ...fields } = JSON.parse(String(init.body));
        return Response.json(await daemon.client.applyDecision("sample-review", revision, { type: action, ...fields }));
      }
      return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
    };
    render(Shell, { client: createReviewClient(fetcher, () => ({ close() {} }) as EventSource) });
    await screen.findByRole("heading", { level: 1, name: "Sample review" });
    return { daemon, posts, before: daemon.current.decisions };
  }

  it("refuses Accept the rest, saves nothing and does not try the plain address", async () => {
    const { daemon, posts, before } = await openOnOlderDaemon();
    await fireEvent.click(restButton());
    await fireEvent.click(within(popover()).getByRole("button", { name: /^Accept/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not save: Not found");
    expect(posts).toEqual(["accept-rest-confirmed"]);
    expect(daemon.changes).toEqual([]);
    expect(daemon.current.decisions).toEqual(before);
    expect(decided()).toBe("1 of 5 decided");
  });

  it("refuses Submit, saves nothing and never shows the submitted view", async () => {
    const { daemon, posts, before } = await openOnOlderDaemon();
    await fireEvent.click(submitButton());
    await waitFor(() => expect(within(sheet()).getByRole("button", { name: "Submit" }).getAttribute("aria-disabled")).toBeNull());
    await fireEvent.click(within(sheet()).getByRole("button", { name: "Submit" }));
    expect((await within(sheet()).findByRole("alert")).textContent).toContain("Could not save: Not found");
    expect(posts).toEqual(["submit-confirmed"]);
    expect(daemon.changes).toEqual([]);
    expect(daemon.current.decisions).toEqual(before);
    expect(screen.queryByTestId("submitted-view")).toBeNull();
  });
});

describe("review action addresses", () => {
  it.each<[DecisionChange | ReviewChange, string]>([
    [{ type: "accept-rest", confirmedItemIds: [] }, "accept-rest-confirmed"],
    [{ type: "submit", confirmedDecisions: [] }, "submit-confirmed"],
    [{ type: "submit", seenStale: [], confirmedDecisions: [] }, "submit-confirmed"],
    [{ type: "accept-rest" }, "accept-rest"],
    [{ type: "submit", seenStale: [] }, "submit"],
    [{ type: "reopen" }, "reopen"],
    [{ type: "decide", itemId: "one", actionId: "ship" }, "decide"],
    [{ type: "change", itemId: "one", actionId: "drop" }, "change"],
    [{ type: "clear", itemId: "one" }, "clear"],
  ])("sends %j to %s", async (change, action) => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({}));
    await createReviewClient(fetcher).applyDecision("sample-review", 2, change);
    expect(fetcher.mock.calls.map(([input]) => input)).toEqual([`/api/reviews/sample-review/${action}`]);
  });
});
