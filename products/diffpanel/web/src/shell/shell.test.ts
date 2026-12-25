import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { isDecisionItem, reduceReviewDecisions, reviewDecisionsSchema, type HostInfo, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionClient, ReviewClient, ReviewEvent, ReviewSummary, StoredReview, StreamStatus } from "../lib/api";
import { createReviewClient } from "../lib/api";
import { parseRoute, reviewPath } from "../lib/route";
import { AppearanceSetting } from "../settings/appearance.svelte";
import type { Appearance } from "../theme/appearance";
import ReviewHeader from "./ReviewHeader.svelte";
import ReviewSidebar from "./ReviewSidebar.svelte";
import Shell from "./Shell.svelte";

// Synthetic reviews only: the repository is public.
const NOW = new Date(2026, 11, 17, 12, 0);
const at = (month: number, day: number) => new Date(2026, month, day, 9, 30).toISOString();

function summary(reviewId: string, title: string, state: "open" | "submitted", createdAt: string, submittedAt: string | null = null): ReviewSummary {
  return { reviewId, revision: 1, title, state, createdAt, submittedAt, url: `http://127.0.0.1:1/r/${reviewId}`, apiUrl: `http://127.0.0.1:1/api/reviews/${reviewId}` };
}

const SUMMARIES = [
  summary("open-older", "Pick the storage engine", "open", at(11, 10)),
  summary("open-newer", "Approve the sample rollout plan", "open", at(11, 16)),
  summary("done-this-month", "Rename the sample flag", "submitted", at(11, 1), at(11, 2)),
  summary("done-november", "Choose the sample font", "submitted", at(10, 3), at(10, 4)),
  summary("done-november-late", "Split the sample module", "submitted", at(10, 20), at(10, 21)),
  summary("done-october", "Drop the sample cache", "submitted", at(9, 5), at(9, 6)),
];

function request(origin = true): ReviewRequest {
  const action = (id: string, kind: "accept" | "reject") => ({ id, kind, label: id, outcome: `The sample is ${id}ed` });
  const item = (id: string) => ({
    id, title: `Sample item ${id}`, group: "g", summary: "A synthetic item", actions: [action("accept", "accept"), action("reject", "reject")],
    recommended: "accept", recommendationReason: "It is a test", comment: { requiredFor: [] }, basis: [],
  });
  return {
    schema: "diffpanel.review/1", reviewId: "open-newer", revision: 3, title: "Approve the sample rollout plan",
    ask: "Decide each sample item.", requestedBy: { agent: "sample-agent" }, createdAt: at(11, 16),
    ...(origin ? { origin: { kind: "orca-item" as const, label: "Orca item 1", title: "A sample Orca item", url: "https://example.test/items/1" } } : {}),
    context: [{ label: "Sample spec", url: "https://example.test/spec", note: "What the sample covers" }],
    groups: [{ id: "g", title: "Group" }],
    items: [item("one"), item("two"), item("three")],
  };
}

function stored(decided: string[] = [], options: { origin?: boolean; cursor?: number } = {}): StoredReview {
  const req = request(options.origin ?? true);
  return {
    request: req,
    decisions: {
      schema: "diffpanel.decisions/1", reviewId: req.reviewId, revision: req.revision, snapshot: "0".repeat(64),
      state: "open", submittedAt: null, summary: "",
      decisions: decided.map((itemId) => ({
        itemId, actionId: "accept", kind: "accept", label: "accept", outcome: "The sample is accepted", comment: null,
        decidedAt: at(11, 16), via: "item", basis: "current",
      })),
      open: req.items.map((item) => item.id).filter((id) => !decided.includes(id)), stale: [],
    },
    progress: [], replies: [], cursor: options.cursor ?? 4,
  };
}

function fakeClient(initial: StoredReview) {
  let current = initial;
  const streams: { reviewId: string; cursor: number; onevent: (event: ReviewEvent) => void; onstatus: (status: StreamStatus) => void; closed: boolean }[] = [];
  const client: ReviewClient = {
    listReviews: vi.fn(async () => SUMMARIES),
    getReview: vi.fn(async (reviewId: string) => (reviewId === current.request.reviewId ? current : null)),
    watch: vi.fn((reviewId, cursor, handlers) => {
      const entry = { reviewId, cursor, ...handlers, closed: false };
      streams.push(entry);
      return () => { entry.closed = true; };
    }),
  };
  return { client, streams, set: (next: StoredReview) => { current = next; } };
}

beforeEach(() => history.replaceState(null, "", "/"));
afterEach(() => cleanup());

describe("sidebar", () => {
  function renderSidebar(activeId: string | null = null) {
    const onopen = vi.fn();
    render(ReviewSidebar, { reviews: SUMMARIES, activeId, now: NOW, onopen });
    return onopen;
  }
  const titles = (section: HTMLElement) => within(section).queryAllByRole("link").map((link) => link.querySelector(".t")?.textContent);

  it("groups open reviews under Needs you, newest first, and submitted ones under Submitted", () => {
    renderSidebar();
    const needsYou = screen.getByRole("region", { name: "Needs you" });
    expect(titles(needsYou)).toEqual(["Approve the sample rollout plan", "Pick the storage engine"]);
    const submitted = screen.getByRole("region", { name: "Submitted" });
    expect(within(submitted).getByRole("heading").textContent).toContain("4");
    expect(screen.getByText("2 waiting · reviews from any agent over MCP")).toBeTruthy();
  });

  it("folds submitted reviews from earlier months by month, newest month first", () => {
    renderSidebar();
    const submitted = screen.getByRole("region", { name: "Submitted" });
    const folds = [...submitted.querySelectorAll("details")];
    expect(folds.map((fold) => [...fold.querySelectorAll("summary span")].map((span) => span.textContent).join(" ")))
      .toEqual(["November 2026 2", "October 2026 1"]);
    expect(folds.every((fold) => !fold.open)).toBe(true);
    expect(titles(folds[0]!)).toEqual(["Split the sample module", "Choose the sample font"]);
    // This month's submissions stay unfolded.
    const loose = [...submitted.querySelectorAll(":scope > a")].map((link) => link.querySelector(".t")?.textContent);
    expect(loose).toEqual(["Rename the sample flag"]);
  });

  it("opens the fold that holds the active review", () => {
    renderSidebar("done-october");
    const fold = screen.getByText("October 2026").closest("details")!;
    expect(fold.open).toBe(true);
  });

  it("keeps a fold the reader opened when the list refreshes", async () => {
    const onopen = vi.fn();
    const { rerender } = render(ReviewSidebar, { reviews: SUMMARIES, now: NOW, onopen });
    const fold = () => screen.getByText("October 2026").closest("details")!;
    fold().open = true;
    await fireEvent(fold(), new Event("toggle"));
    await rerender({ reviews: SUMMARIES.map((review) => ({ ...review })), now: NOW, onopen });
    expect(fold().open).toBe(true);
  });

  it("keeps a fold the reader closed under a filter when the list refreshes", async () => {
    const onopen = vi.fn();
    const { rerender } = render(ReviewSidebar, { reviews: SUMMARIES, now: NOW, onopen });
    await fireEvent.input(screen.getByRole("textbox", { name: "Filter reviews" }), { target: { value: "sample" } });
    const fold = () => screen.getByText("November 2026").closest("details")!;
    expect(fold().open).toBe(true);
    fold().open = false;
    await fireEvent(fold(), new Event("toggle"));
    await rerender({ reviews: SUMMARIES.map((review) => ({ ...review })), now: NOW, onopen });
    expect(fold().open).toBe(false);
  });

  it("shows no counts or empty states before the list loads", () => {
    render(ReviewSidebar, { reviews: [], now: NOW, loading: true, onopen: vi.fn() });
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("Nothing waiting for you.")).toBeNull();
    expect(screen.queryByText(/waiting · reviews/)).toBeNull();
  });

  it("filters by title across both groups", async () => {
    renderSidebar();
    await fireEvent.input(screen.getByRole("textbox", { name: "Filter reviews" }), { target: { value: "SAMPLE f" } });
    expect(titles(screen.getByRole("region", { name: "Needs you" }))).toEqual([]);
    expect(screen.getByText("No match.")).toBeTruthy();
    const submitted = screen.getByRole("region", { name: "Submitted" });
    expect(titles(submitted)).toEqual(["Rename the sample flag", "Choose the sample font"]);
    // A filter opens the folds it matches.
    expect(screen.getByText("November 2026").closest("details")!.open).toBe(true);
  });

  it("collapses to a rail and expands again", async () => {
    const onopen = renderSidebar("open-newer");
    const toggle = screen.getByRole("button", { name: "Hide the review list" });
    await fireEvent.click(toggle);
    expect(screen.queryByRole("textbox", { name: "Filter reviews" })).toBeNull();
    const rail = screen.getAllByRole("link").filter((link) => link.classList.contains("railitem"));
    expect(rail).toHaveLength(SUMMARIES.length);
    const current = rail.find((link) => link.getAttribute("aria-current") === "page");
    expect(current?.getAttribute("aria-label")).toBe("Approve the sample rollout plan, needs you");
    expect(rail.at(-1)?.getAttribute("aria-label")).toBe("Drop the sample cache, submitted");
    await fireEvent.click(rail[1]!);
    expect(onopen).toHaveBeenCalledWith("open-older");
    await fireEvent.click(screen.getByRole("button", { name: "Show the review list" }));
    expect(screen.getByRole("textbox", { name: "Filter reviews" })).toBeTruthy();
  });

  it("links each row to its review page", async () => {
    const onopen = renderSidebar();
    const row = screen.getByText("Pick the storage engine").closest("a")!;
    expect(row.getAttribute("href")).toBe("/r/open-older");
    await fireEvent.click(row);
    expect(onopen).toHaveBeenCalledWith("open-older");
  });
});

describe("the theme switch in the sidebar", () => {
  const setting = (client: ConstructorParameters<typeof AppearanceSetting>[0]) => new AppearanceSetting(client);
  beforeEach(() => localStorage.clear());

  it("names each choice, shows it as a tooltip and keeps it in the tab order, also on the rail", async () => {
    const appearance = setting({ setAppearance: async (value) => value });
    render(ReviewSidebar, { reviews: SUMMARIES, now: NOW, appearance, onopen: vi.fn() });
    const check = () => {
      const radios = within(screen.getByRole("radiogroup", { name: "Appearance" })).getAllByRole<HTMLInputElement>("radio");
      expect(radios.map((radio) => radio.getAttribute("aria-label"))).toEqual(["System", "Light", "Dark"]);
      expect(radios.map((radio) => radio.closest("label")!.title)).toEqual(["System", "Light", "Dark"]);
      // Native radios in one group: Tab reaches the current choice and the arrow keys move it.
      expect(radios[0]?.name).toBeTruthy();
      expect(new Set(radios.map((radio) => radio.name)).size).toBe(1);
      for (const radio of radios) {
        expect(radio.tabIndex).toBe(0);
        radio.focus();
        expect(document.activeElement).toBe(radio);
      }
    };
    check();
    await fireEvent.click(screen.getByRole("button", { name: "Hide the review list" }));
    check();
    await fireEvent.click(screen.getByRole("radio", { name: "Dark" }));
    expect(appearance.value).toBe("dark");
  });

  it("returns to the saved choice and says so when a save fails", async () => {
    const appearance = setting({ getAppearance: async () => "light", setAppearance: async () => { throw new Error("disk full"); } });
    await appearance.refresh();
    render(ReviewSidebar, { reviews: SUMMARIES, now: NOW, appearance, onopen: vi.fn() });
    await fireEvent.click(screen.getByRole("radio", { name: "Dark" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not save the appearance. disk full");
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Light" }).checked).toBe(true);
  });

  it("still announces a failed save on the rail", async () => {
    render(ReviewSidebar, {
      reviews: SUMMARIES, now: NOW, onopen: vi.fn(),
      appearance: setting({ setAppearance: async () => { throw new Error("disk full"); } }),
    });
    await fireEvent.click(screen.getByRole("button", { name: "Hide the review list" }));
    await fireEvent.click(screen.getByRole("radio", { name: "Dark" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not save the appearance. disk full");
  });

  it("is left out when the host does not keep the appearance", () => {
    render(ReviewSidebar, { reviews: SUMMARIES, now: NOW, appearance: setting({}), onopen: vi.fn() });
    expect(screen.queryByRole("radiogroup", { name: "Appearance" })).toBeNull();
  });
});

describe("sidebar in a narrow window", () => {
  function stubWidth(narrow: boolean) {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: narrow && query === "(max-width: 640px)", media: query }));
  }
  afterEach(() => vi.unstubAllGlobals());

  it.each(["modern", "legacy"])("uses the %s media listener to switch the expanded list on resize", async (listener) => {
    const events = new EventTarget();
    const media = listener === "modern" ? Object.assign(events, { matches: false }) : {
      matches: false,
      addListener: (callback: EventListener) => events.addEventListener("change", callback),
      removeListener: (callback: EventListener) => events.removeEventListener("change", callback),
    };
    vi.stubGlobal("matchMedia", () => media);
    render(ReviewSidebar, { reviews: SUMMARIES, now: NOW, onopen: vi.fn() });
    const sidebar = screen.getByRole("complementary", { name: "Reviews" });
    const setNarrow = (matches: boolean) => {
      media.matches = matches;
      events.dispatchEvent(Object.assign(new Event("change"), { matches }));
    };

    expect(sidebar.classList.contains("narrow")).toBe(false);
    setNarrow(true);
    await waitFor(() => expect(sidebar.classList.contains("narrow")).toBe(true));
    expect(screen.getByRole("button", { name: "Hide the review list" }).getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(screen.getByRole("button", { name: "Hide the review list" }));
    await fireEvent.click(screen.getByRole("button", { name: "Show the review list" }));
    expect(sidebar.classList.contains("narrow")).toBe(true);
    expect(screen.getByRole("textbox", { name: "Filter reviews" })).toBeTruthy();
    setNarrow(false);
    await waitFor(() => expect(sidebar.classList.contains("narrow")).toBe(false));
    expect(screen.getByRole("textbox", { name: "Filter reviews" })).toBeTruthy();
  });

  it("keeps focus on the brand link when it closes the narrow list", async () => {
    stubWidth(true);
    const onopen = vi.fn();
    render(ReviewSidebar, { reviews: SUMMARIES, now: NOW, onopen });
    await fireEvent.click(screen.getByRole("button", { name: "Show the review list" }));
    const brand = screen.getByRole("link", { name: "Diffpanel" });
    brand.focus();
    await fireEvent.click(brand);

    expect(onopen).toHaveBeenCalledWith(null);
    expect(screen.getByRole("button", { name: "Show the review list" })).toBeTruthy();
    expect(document.activeElement).toBe(brand);
  });

  it("closes the narrow overlay on Escape or when focus or a pointer press moves into the review", async () => {
    stubWidth(true);
    history.replaceState(null, "", reviewPath("open-newer"));
    render(Shell, { client: fakeClient(stored()).client, now: NOW });
    const origin = await screen.findByRole("link", { name: /From Orca/ });
    const toggle = screen.getByRole("button", { name: "Show the review list" });
    const filter = () => screen.getByRole("textbox", { name: "Filter reviews" });
    const expectClosed = () => expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await fireEvent.click(toggle);
    filter().focus();
    await fireEvent.keyDown(filter(), { key: "Escape" });
    expectClosed();
    expect(document.activeElement).toBe(toggle);

    await fireEvent.click(toggle);
    filter().focus();
    origin.focus();
    await waitFor(expectClosed);
    expect(document.activeElement).toBe(origin);

    await fireEvent.click(toggle);
    origin.blur();
    expect(document.activeElement).toBe(document.body);
    origin.focus();
    await waitFor(expectClosed);
    expect(document.activeElement).toBe(origin);

    await fireEvent.click(toggle);
    await fireEvent.pointerDown(origin);
    expectClosed();
  });

  it("hands the width back to the review picked from the expanded list", async () => {
    stubWidth(true);
    const onopen = vi.fn();
    render(ReviewSidebar, { reviews: SUMMARIES, now: NOW, onopen });
    await fireEvent.click(screen.getByRole("button", { name: "Show the review list" }));
    await fireEvent.click(screen.getByText("Pick the storage engine").closest("a")!);
    expect(onopen).toHaveBeenCalledWith("open-older");
    expect(screen.getByRole("button", { name: "Show the review list" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Filter reviews" })).toBeNull();
  });

  it("keeps a keyboard reader's place on the rail after a pick", async () => {
    stubWidth(true);
    render(ReviewSidebar, { reviews: SUMMARIES, now: NOW, onopen: vi.fn() });
    await fireEvent.click(screen.getByRole("button", { name: "Show the review list" }));
    const row = screen.getByText("Pick the storage engine").closest("a")!;
    row.focus();
    await fireEvent.click(row);
    await waitFor(() => expect(document.activeElement?.getAttribute("href")).toBe("/r/open-older"));
    expect(document.activeElement?.classList.contains("railitem")).toBe(true);
  });

  it("keeps the list open after a pick in a wide window", async () => {
    stubWidth(false);
    const onopen = vi.fn();
    render(ReviewSidebar, { reviews: SUMMARIES, now: NOW, onopen });
    await fireEvent.click(screen.getByText("Pick the storage engine").closest("a")!);
    expect(onopen).toHaveBeenCalledWith("open-older");
    expect(screen.getByRole("textbox", { name: "Filter reviews" })).toBeTruthy();
  });
});

describe("header", () => {
  it("shows the origin as a link, the sender, the revision, the ask, the sources and the progress", async () => {
    render(ReviewHeader, { review: stored(["one"]), stream: "live" });
    const origin = screen.getByRole("link", { name: /From Orca · Orca item 1/ });
    expect(origin.getAttribute("href")).toBe("https://example.test/items/1");
    expect(origin.getAttribute("title")).toBe("A sample Orca item");
    expect(screen.getByText(/Requested by sample-agent/)).toBeTruthy();
    expect(screen.getByText("revision 3")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Approve the sample rollout plan");
    expect(screen.getByText("Decide each sample item.")).toBeTruthy();
    expect(screen.getByTestId("progress").textContent).toBe("1 of 3 decided");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("1");
    const scope = screen.getByText("Scope and sources").closest("details")!;
    expect(scope.open).toBe(false);
    expect(within(scope).getByRole("link", { name: "Sample spec" }).getAttribute("href")).toBe("https://example.test/spec");
    expect(screen.getByText("Live")).toBeTruthy();
  });

  it("renders without an origin, and never clamps an ask that has no sources to open", () => {
    const review = stored([], { origin: false });
    delete review.request.context;
    render(ReviewHeader, { review });
    expect(screen.getByText("Decide each sample item.").classList.contains("clamp")).toBe(false);
    expect(screen.queryByRole("link", { name: /From / })).toBeNull();
    expect(screen.getByText(/Requested by sample-agent/)).toBeTruthy();
    expect(screen.getByTestId("progress").textContent).toBe("0 of 3 decided");
  });
});

describe("shell", () => {
  it("refreshes the editor preference when reopening a review from the list", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const review = stored();
    review.request.items.find(isDecisionItem)!.evidence = [{
      type: "code", repo: "example/demo", path: "src/main.ts",
      commit: "test-commit", startLine: 4, endLine: 6, excerpt: "first\nsecond\nthird", focusLines: [90, 6, 5],
    }];
    let editor: HostInfo["currentEditor"] = "cursor";
    const host: HostInfo = {
      kind: "diffpanel.host/1", currentEditor: editor, scannedAt: at(11, 16),
      editors: [
        { id: "cursor", name: "Cursor", command: "cursor", found: { via: "path", path: "/test/bin/cursor" } },
        { id: "vscode", name: "VS Code", command: "code", found: { via: "path", path: "/test/bin/code" } },
      ],
    };
    render(Shell, {
      client: fakeClient(review).client, now: NOW,
      hostClient: {
        getHost: async () => ({ ...host, currentEditor: editor }),
        getSettings: async () => ({ editor }),
        rescan: async () => host,
        setEditor: async (id) => ({ editor: id }),
        getRepositories: async () => ({ repositories: [{ repository: "example/demo", folder: "/test/demo", source: "found" }] }),
      },
    });
    expect(await screen.findByRole("link", { name: "Open in Cursor" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("link", { name: "Diffpanel" }));
    expect(await screen.findByText("Pick a review from the list.")).toBeTruthy();

    editor = "vscode";
    await fireEvent.focus(window);
    await fireEvent.click(screen.getByText("Approve the sample rollout plan", { selector: ".t" }).closest("a")!);
    expect((await screen.findByRole("link", { name: "Open in VS Code" })).getAttribute("href"))
      .toBe("vscode://file/test/demo/src/main.ts:5");
  });

  it("shows the host's appearance on load and picks up a change when the window is focused", async () => {
    let appearance: "light" | "dark" = "dark";
    const never = () => new Promise<never>(() => undefined);
    render(Shell, {
      client: fakeClient(stored()).client, now: NOW,
      hostClient: {
        getHost: never, getSettings: never, rescan: never, setEditor: never, getRepositories: never,
        getAppearance: async () => appearance, setAppearance: async (value) => value,
      },
    });
    const theme = () => document.documentElement.dataset.theme;
    await waitFor(() => expect(theme()).toBe("dark"));
    appearance = "light";
    await fireEvent.focus(window);
    await waitFor(() => expect(theme()).toBe("light"));
  });

  it("keeps the sidebar's theme switch and Settings on the same choice", async () => {
    // jsdom has no modal dialogs.
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
    const never = () => new Promise<never>(() => undefined);
    const setAppearance = vi.fn(async (value: Appearance) => value);
    render(Shell, {
      client: fakeClient(stored()).client, now: NOW,
      hostClient: {
        getHost: never, getSettings: never, rescan: never, setEditor: never, getRepositories: never,
        getAppearance: async () => "dark", setAppearance,
      },
    });
    const sidebar = within(screen.getByRole("complementary", { name: "Reviews" }));
    const checked = (scope: Pick<typeof sidebar, "getAllByRole">) =>
      scope.getAllByRole<HTMLInputElement>("radio", { hidden: true }).filter((radio) => radio.checked).map((radio) => radio.value);
    await waitFor(() => expect(checked(sidebar)).toEqual(["dark"]));
    await fireEvent.click(sidebar.getByRole("button", { name: "Settings" }));
    const settings = within(within(screen.getByRole("dialog", { hidden: true })).getByRole("radiogroup", { name: "Appearance", hidden: true }));
    expect(checked(settings)).toEqual(["dark"]);

    await fireEvent.click(sidebar.getByRole("radio", { name: "Light" }));
    expect(setAppearance).toHaveBeenLastCalledWith("light");
    await waitFor(() => expect(checked(settings)).toEqual(["light"]));
    expect(document.documentElement.dataset.theme).toBe("light");

    await fireEvent.click(settings.getByRole("radio", { name: "System", hidden: true }));
    expect(setAppearance).toHaveBeenLastCalledWith("system");
    await waitFor(() => expect(checked(sidebar)).toEqual(["system"]));
  });

  it("opens the routed review and updates the progress from a streamed event", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const fake = fakeClient(stored(["one"], { cursor: 7 }));
    render(Shell, { client: fake.client, now: NOW });
    await waitFor(() => expect(screen.getByTestId("progress").textContent).toBe("1 of 3 decided"));
    await waitFor(() => expect(fake.streams).toHaveLength(1));
    const [stream] = fake.streams;
    expect(stream).toMatchObject({ reviewId: "open-newer", cursor: 7 });
    stream!.onstatus("live");
    await waitFor(() => expect(screen.getByText("Live")).toBeTruthy());

    const next = stored(["one", "two"], { cursor: 8 });
    fake.set(next);
    stream!.onevent({
      kind: "decided", itemId: "two", decision: next.decisions.decisions[1]!,
      sequence: 8, reviewId: "open-newer", revision: 3, createdAt: at(11, 17),
    });
    await waitFor(() => expect(screen.getByTestId("progress").textContent).toBe("2 of 3 decided"));
  });

  it("keeps the response cursor out of the Decisions JSON while the follow-up load is pending", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const review = stored();
    const fake = fakeClient(review);
    let release: (value: StoredReview) => void = () => {};
    const answer = reduceReviewDecisions(review.request, review.decisions, { type: "decide", itemId: "one", actionId: "accept", decidedAt: at(11, 16) });
    if (!answer.ok) throw new Error(answer.reason);
    const client: ReviewClient & DecisionClient = {
      ...fake.client,
      applyDecision: vi.fn(async () => {
        // The follow-up GET stays open until the test releases it.
        vi.mocked(fake.client.getReview).mockImplementation(() => new Promise<StoredReview>((resolve) => { release = resolve; }));
        return { ...answer.decisions, cursor: 5 };
      }),
    };
    render(Shell, { client, now: NOW });
    await waitFor(() => expect(screen.getByTestId("progress").textContent).toBe("0 of 3 decided"));
    await fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    await fireEvent.click(within(await screen.findByRole("group", { name: /^Decision for/ })).getByRole("button", { name: /^\S*\s*accept/ }));

    await waitFor(() => expect(vi.mocked(fake.client.getReview)).toHaveBeenCalledTimes(2));
    const shown = JSON.parse(screen.getByTestId("json").textContent!);
    expect(shown).not.toHaveProperty("cursor");
    expect(reviewDecisionsSchema.parse(shown).decisions.map((decision) => decision.itemId)).toEqual(["one"]);
    release(stored(["one"], { cursor: 5 }));
    await waitFor(() => expect(screen.getByTestId("progress").textContent).toBe("1 of 3 decided"));
  });

  it("navigates from the sidebar and closes the previous stream", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const fake = fakeClient(stored());
    render(Shell, { client: fake.client, now: NOW });
    await waitFor(() => expect(fake.streams).toHaveLength(1));
    await waitFor(() => expect(screen.getByText("Pick the storage engine")).toBeTruthy());
    await fireEvent.click(screen.getByText("Pick the storage engine").closest("a")!);
    expect(location.pathname).toBe("/r/open-older");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Review not found" })).toBeTruthy());
    expect(fake.streams[0]!.closed).toBe(true);
  });

  it("reloads the same review from a non-canonical URL without resetting its scroll", async () => {
    history.replaceState(null, "", "/r/%6Fpen-newer");
    const fake = fakeClient(stored());
    render(Shell, { client: fake.client, now: NOW });
    const link = await screen.findByRole("link", { name: /^Approve the sample rollout plan/ });
    await screen.findByRole("heading", { level: 1, name: "Approve the sample rollout plan" });
    const pane = screen.getByRole("main");
    pane.scrollTo = vi.fn();
    pane.scrollTop = 250;

    await fireEvent.click(link);

    expect(location.pathname).toBe(reviewPath("open-newer"));
    await waitFor(() => expect(fake.client.getReview).toHaveBeenCalledTimes(2));
    expect(fake.client.watch).toHaveBeenCalledTimes(1);
    expect(pane.scrollTo).not.toHaveBeenCalled();
    expect(pane.scrollTop).toBe(250);
  });

  it("resets the pane when Back and Forward cross between a review and the schema page", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    render(Shell, { client: fakeClient(stored()).client, now: NOW });
    const pane = screen.getByRole("main");
    pane.scrollTo = (options?: number | ScrollToOptions) => {
      if (typeof options === "object") pane.scrollTop = options.top ?? 0;
    };
    await screen.findByRole("heading", { level: 1, name: "Approve the sample rollout plan" });
    await fireEvent.click(screen.getByRole("link", { name: "Report schema" }));
    pane.scrollTop = 410;

    history.back();

    await screen.findByRole("heading", { level: 1, name: "Approve the sample rollout plan" });
    expect(pane.scrollTop).toBe(0);
    pane.scrollTop = 120;

    history.forward();

    await screen.findByRole("heading", { level: 1, name: "Report schema" });
    expect(pane.scrollTop).toBe(0);
  });

  it("reloads the open review when the list shows a new revision", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const fake = fakeClient(stored());
    render(Shell, { client: fake.client, now: NOW });
    await waitFor(() => expect(screen.getByText("revision 3")).toBeTruthy());
    const next = stored();
    next.request = { ...next.request, revision: 4, title: "Approve the revised sample plan" };
    fake.set(next);
    vi.mocked(fake.client.listReviews).mockResolvedValue(SUMMARIES.map((review) =>
      review.reviewId === "open-newer" ? { ...review, revision: 4 } : review));
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Approve the revised sample plan"));
  });

  it("reloads again when the list shows a new revision during a load", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const fake = fakeClient(stored());
    render(Shell, { client: fake.client, now: NOW });
    await waitFor(() => expect(screen.getByText("revision 3")).toBeTruthy());
    let release!: () => void;
    const old = stored();
    vi.mocked(fake.client.getReview).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(old); }));
    fake.streams[0]!.onevent({ kind: "cleared", itemId: "one", sequence: 5, reviewId: "open-newer", revision: 3, createdAt: at(11, 17) });
    const next = stored();
    next.request = { ...next.request, revision: 4, title: "Approve the revised sample plan" };
    fake.set(next);
    vi.mocked(fake.client.listReviews).mockResolvedValue(SUMMARIES.map((review) =>
      review.reviewId === "open-newer" ? { ...review, revision: 4 } : review));
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(fake.client.listReviews).toHaveBeenCalledTimes(2));
    release();
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Approve the revised sample plan"));
  });

  it("retries a failed first load when the review is opened again, then follows its stream", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const fake = fakeClient(stored());
    vi.mocked(fake.client.getReview).mockRejectedValueOnce(new Error("Diffpanel is starting"));
    render(Shell, { client: fake.client, now: NOW });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Could not load this review" })).toBeTruthy());
    expect(fake.streams).toHaveLength(0);
    await waitFor(() => expect(screen.getByText("Approve the sample rollout plan", { selector: ".t" })).toBeTruthy());
    await fireEvent.click(screen.getByText("Approve the sample rollout plan", { selector: ".t" }).closest("a")!);
    await waitFor(() => expect(screen.getByTestId("progress").textContent).toBe("0 of 3 decided"));
    expect(fake.streams).toHaveLength(1);
  });

  it("replaces a stream the browser gave up on", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const fake = fakeClient(stored());
    render(Shell, { client: fake.client, now: NOW });
    await waitFor(() => expect(fake.streams).toHaveLength(1));
    fake.streams[0]!.onstatus("offline");
    expect(fake.streams[0]!.closed).toBe(true);
    await waitFor(() => expect(screen.getByText("Offline")).toBeTruthy());
    await fireEvent.click(screen.getByText("Approve the sample rollout plan", { selector: ".t" }).closest("a")!);
    await waitFor(() => expect(fake.streams).toHaveLength(2));
    expect(fake.streams[1]!.closed).toBe(false);
  });

  it("closes the stream while the tab is hidden and resumes from the new cursor", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const fake = fakeClient(stored([], { cursor: 2 }));
    render(Shell, { client: fake.client, now: NOW });
    await waitFor(() => expect(fake.streams).toHaveLength(1));
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(fake.streams[0]!.closed).toBe(true);
    fake.set(stored(["one"], { cursor: 5 }));
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(fake.streams).toHaveLength(2));
    expect(fake.streams[1]).toMatchObject({ cursor: 5, closed: false });
    expect(screen.getByTestId("progress").textContent).toBe("1 of 3 decided");
    visibility.mockRestore();
  });

  it("shows the list at /", async () => {
    const fake = fakeClient(stored());
    render(Shell, { client: fake.client, now: NOW });
    await waitFor(() => expect(screen.getByText("Pick a review from the list.")).toBeTruthy());
    expect(fake.client.getReview).not.toHaveBeenCalled();
  });
});

describe("review loading", () => {
  function listedAt(revision: number) {
    return SUMMARIES.map((review) => review.reviewId === "open-newer" ? { ...review, revision } : review);
  }

  /** The stored review one revision after the default one, as the daemon serves it after a publish. */
  function revised(decided: string[] = [], options: { cursor?: number; title?: string } = {}) {
    const next = stored(decided, options);
    next.request = { ...next.request, ...(options.title ? { title: options.title } : {}), revision: 4 };
    next.decisions.revision = 4;
    return next;
  }

  type Fake = ReturnType<typeof fakeClient>;
  /** Renders the routed review under fake timers, past its first load, and always restores real timers. */
  async function underFakeTimers(first: StoredReview, run: (fake: Fake) => Promise<void>, options: { listed?: number; prepare?: (fake: Fake) => void } = {}) {
    vi.useFakeTimers();
    history.replaceState(null, "", reviewPath("open-newer"));
    const fake = fakeClient(first);
    options.prepare?.(fake);
    if (options.listed !== undefined) vi.mocked(fake.client.listReviews).mockResolvedValue(listedAt(options.listed));
    const { unmount } = render(Shell, { client: fake.client, now: NOW });
    try {
      await vi.advanceTimersByTimeAsync(0);
      await run(fake);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  }

  it("keeps a filtered fold closed across equivalent dotted-I spellings", async () => {
    const entry = summary("sample-office", "İstanbul office", "submitted", at(9, 5), at(9, 6));
    render(ReviewSidebar, { reviews: [entry], now: NOW, onopen: vi.fn() });
    const filter = screen.getByRole("textbox", { name: "Filter reviews" });
    await fireEvent.input(filter, { target: { value: "İstanbul" } });
    const fold = screen.getByText("October 2026").closest("details")!;
    expect(fold.open).toBe(true);
    fold.open = false;
    await fireEvent(fold, new Event("toggle"));

    for (const value of ["istanbul", "I\u0307stanbul"]) {
      await fireEvent.input(filter, { target: { value } });
      expect(fold.open).toBe(false);
    }
  });

  it("catches up when the list gets ahead during the first load", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const older = stored();
    const newer = stored([], { cursor: 8 });
    newer.request = { ...newer.request, revision: 4, title: "Approve the revised sample plan" };
    newer.decisions.revision = 4;
    const fake = fakeClient(older);
    let finishFirst!: (value: StoredReview) => void;
    let finishCatchUp!: (value: StoredReview) => void;
    let finishList!: (value: ReviewSummary[]) => void;
    vi.mocked(fake.client.getReview)
      .mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { finishCatchUp = resolve; }));
    vi.mocked(fake.client.listReviews).mockReturnValueOnce(new Promise((resolve) => { finishList = resolve; }));

    render(Shell, { client: fake.client, now: NOW });
    await waitFor(() => expect(fake.client.getReview).toHaveBeenCalledTimes(1));
    finishList(listedAt(4));
    await screen.findByText("revision 4");
    finishFirst(older);
    await waitFor(() => expect(fake.client.getReview).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("heading", { name: older.request.title })).toBeNull();
    expect(fake.streams).toHaveLength(0);

    finishCatchUp(newer);
    await screen.findByRole("heading", { name: newer.request.title });
    expect(fake.streams).toMatchObject([{ cursor: 8 }]);
  });

  it("yields after one catch-up if the store keeps returning an older revision", async () => {
    const older = stored();
    let reads = 0;
    await underFakeTimers(older, async (fake) => {
      expect(screen.getByRole("heading", { name: older.request.title })).toBeTruthy();

      vi.mocked(fake.client.listReviews).mockResolvedValue(listedAt(4));
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.client.getReview).toHaveBeenCalledTimes(3);
      const staleHeading = screen.getByRole("heading", { name: older.request.title, hidden: true });
      expect(staleHeading.closest<HTMLElement>(".behind")?.inert).toBe(true);
      expect(screen.getByRole("alert").textContent).toContain("Could not load the newer revision");
      const stream = fake.streams[0]!;
      stream.onstatus("live");
      for (const sequence of [5, 6]) {
        stream.onevent({ kind: "cleared", itemId: "one", sequence, reviewId: "open-newer", revision: 3, createdAt: at(11, 17) });
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(fake.client.getReview).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(fake.client.getReview).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(1);
      expect(fake.client.getReview).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(fake.client.getReview).toHaveBeenCalledTimes(9);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fake.client.listReviews).toHaveBeenCalledTimes(3);
      expect(fake.client.getReview).toHaveBeenCalledTimes(9);
    }, {
      prepare: (fake) => vi.mocked(fake.client.getReview).mockImplementation(async () => {
        if (++reads > 9) throw new Error("Unexpected extra review request");
        return older;
      }),
    });
  });

  it("keeps the draft and dismisses the old Submit sheet while a newer revision loads", async () => {
    history.replaceState(null, "", reviewPath("open-newer"));
    const older = stored(["one"]);
    const newer = revised(["one"], { title: "Approve the revised sample plan" });
    const fake = fakeClient(older);
    vi.mocked(fake.client.listReviews).mockResolvedValue(listedAt(3));
    render(Shell, { client: { ...fake.client, applyDecision: vi.fn(async () => older.decisions) }, now: NOW });
    const comment = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment for the agent" });
    await fireEvent.input(comment, { target: { value: "A draft about the sample." } });
    await fireEvent.click(screen.getByRole("button", { name: "Submit 1" }));
    expect(screen.getByRole("dialog")).toBeTruthy();

    let finish!: (value: StoredReview) => void;
    vi.mocked(fake.client.getReview).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    vi.mocked(fake.client.listReviews).mockResolvedValue(listedAt(4));
    window.dispatchEvent(new Event("focus"));
    await screen.findByText("Loading the newer review revision…");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(comment.closest<HTMLElement>(".behind")?.inert).toBe(true);

    finish(newer);
    await screen.findByRole("heading", { name: newer.request.title });
    expect(screen.getByRole("textbox", { name: "Comment for the agent" })).toBe(comment);
    expect(comment.value).toBe("A draft about the sample.");
  });

  describe("focus while a newer revision loads", () => {
    /** Renders the routed review with one decision, then lists revision 4 while its load is still pending. */
    async function behind(focusFirst: () => Promise<void> | void, decisions: Partial<StoredReview["decisions"]> = {}) {
      history.replaceState(null, "", reviewPath("open-newer"));
      const older = stored(["one"]);
      const fake = fakeClient(older);
      vi.mocked(fake.client.listReviews).mockResolvedValue(listedAt(3));
      render(Shell, { client: { ...fake.client, applyDecision: vi.fn(async () => older.decisions) }, now: NOW });
      await screen.findByRole("textbox", { name: "Comment for the agent" });
      await focusFirst();
      let finish!: (value: StoredReview) => void;
      let fail!: (reason: Error) => void;
      vi.mocked(fake.client.getReview).mockReturnValueOnce(new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
      vi.mocked(fake.client.listReviews).mockResolvedValue(listedAt(4));
      window.dispatchEvent(new Event("focus"));
      await screen.findByText("Loading the newer review revision…");
      const revision4 = revised(["one"], { title: "Approve the revised sample plan" });
      const newer = { ...revision4, decisions: { ...revision4.decisions, ...decisions } };
      return { finish: async () => { finish(newer); await screen.findByRole("heading", { name: newer.request.title }); }, fail };
    }
    const notice = () => screen.getByRole("group", { name: "Review update" });

    it("stays on the notice when the load fails", async () => {
      const { fail } = await behind(async () => {
        await fireEvent.click(screen.getByRole("button", { name: "Submit 1" }));
        await waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
      });
      await waitFor(() => expect(document.activeElement).toBe(notice()));

      fail(new Error("Sample snapshot failure"));
      await screen.findByText(/Could not load the newer revision: Sample snapshot failure/);
      expect(document.activeElement).toBe(notice());
    });

    it("returns to the main action when the focused control closed", async () => {
      const { finish } = await behind(async () => {
        await fireEvent.click(screen.getByRole("button", { name: "Submit 1" }));
      });
      await waitFor(() => expect(document.activeElement).toBe(notice()));
      await finish();
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Submit 1" })));
    });

    it("returns to the button that opened the closed confirmation", async () => {
      const rest = () => screen.getByRole("button", { name: /^Accept the rest/ });
      const { finish } = await behind(async () => { await fireEvent.click(rest()); });
      await waitFor(() => expect(document.activeElement).toBe(notice()));
      await finish();
      await waitFor(() => expect(document.activeElement).toBe(rest()));
    });

    it("returns to the comment the reader was writing", async () => {
      const comment = () => screen.getByRole("textbox", { name: "Comment for the agent" });
      const { finish } = await behind(() => comment().focus());
      await waitFor(() => expect(document.activeElement).toBe(notice()));
      await finish();
      await waitFor(() => expect(document.activeElement).toBe(comment()));
    });

    it("leaves focus where the reader moved it meanwhile", async () => {
      const { finish } = await behind(() => screen.getByRole("textbox", { name: "Comment for the agent" }).focus());
      await waitFor(() => expect(document.activeElement).toBe(notice()));
      const filter = screen.getByRole("textbox", { name: "Filter reviews" });
      filter.focus();
      await finish();
      await new Promise((resolve) => setTimeout(resolve));
      expect(document.activeElement).toBe(filter);
    });

    it("does not return to a closed confirmation's button after the reader left the notice", async () => {
      const { finish } = await behind(async () => {
        await fireEvent.click(screen.getByRole("button", { name: "Submit 1" }));
        await waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
      });
      await waitFor(() => expect(document.activeElement).toBe(notice()));
      // A click on a blank part of the page leaves focus on the body.
      notice().blur();
      expect(document.activeElement).toBe(document.body);
      await finish();
      await new Promise((resolve) => setTimeout(resolve));
      expect(document.activeElement).toBe(document.body);
    });

    describe("when the newer revision was submitted in another tab", () => {
      const submitted = { state: "submitted", submittedAt: "2026-07-24T09:30:00Z" } as const;
      const openSubmit = async () => {
        await fireEvent.click(screen.getByRole("button", { name: "Submit 1" }));
        await waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
      };

      it("leaves focus alone after the reader left the notice", async () => {
        const { finish } = await behind(openSubmit, submitted);
        await waitFor(() => expect(document.activeElement).toBe(notice()));
        notice().blur();
        await finish();
        expect(screen.getByRole("button", { name: /Reopen/ })).toBeTruthy();
        await new Promise((resolve) => setTimeout(resolve));
        expect(document.activeElement).toBe(document.body);
      });

      it("goes to the main action while the reader waits on the notice", async () => {
        const { finish } = await behind(openSubmit, submitted);
        await waitFor(() => expect(document.activeElement).toBe(notice()));
        await finish();
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: /Reopen/ })));
      });
    });

    it("does not take focus from the sidebar", async () => {
      const { finish } = await behind(() => screen.getByRole("textbox", { name: "Filter reviews" }).focus());
      await new Promise((resolve) => setTimeout(resolve));
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Filter reviews" }));
      await finish();
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Filter reviews" }));
    });
  });

  it("backs off to 30 seconds across successful snapshots until a stream goes live", async () => {
    await underFakeTimers(stored(), async (fake) => {
      for (const [index, delay] of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000].entries()) {
        fake.streams[index]!.onstatus("offline");
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(fake.client.getReview).toHaveBeenCalledTimes(index + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(fake.client.getReview).toHaveBeenCalledTimes(index + 2);
        expect(fake.streams).toHaveLength(index + 2);
      }

      fake.streams[6]!.onstatus("live");
      fake.streams[6]!.onstatus("offline");
      await vi.advanceTimersByTimeAsync(1_999);
      expect(fake.client.getReview).toHaveBeenCalledTimes(7);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.client.getReview).toHaveBeenCalledTimes(8);
    }, { listed: 3 });
  });

  it("loads a newly listed revision without interrupting a pending stream reconnect", async () => {
    await underFakeTimers(stored(), async (fake) => {
      fake.streams[0]!.onstatus("offline");
      const newer = revised([], { cursor: 9, title: "Approve the revised sample plan" });
      fake.set(newer);
      vi.mocked(fake.client.listReviews).mockResolvedValue(listedAt(4));
      window.dispatchEvent(new Event("focus"));

      await vi.advanceTimersByTimeAsync(1_999);
      expect(screen.getByRole("heading", { name: newer.request.title })).toBeTruthy();
      expect(fake.streams).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.streams[1]).toMatchObject({ cursor: 9, closed: false });
    }, { listed: 3 });
  });

  it("resets snapshot retry after a successful read on a stream that stays live", async () => {
    await underFakeTimers(stored(), async (fake) => {
      const stream = fake.streams[0]!;
      stream.onstatus("live");
      for (const sequence of [5, 6]) {
        vi.mocked(fake.client.getReview).mockRejectedValueOnce(new Error("Sample snapshot failure"));
        stream.onevent({ kind: "cleared", itemId: "one", sequence, reviewId: "open-newer", revision: 3, createdAt: at(11, 17) });
        await vi.advanceTimersByTimeAsync(1_999);
        expect(screen.getByRole("alert").textContent).toContain("Sample snapshot failure");
        await vi.advanceTimersByTimeAsync(1);
        expect(screen.queryByRole("alert")).toBeNull();
      }
      expect(fake.streams).toHaveLength(1);
    }, { listed: 3 });
  });

  it("waits for a pending snapshot retry when a stream reconnect is due first", async () => {
    await underFakeTimers(stored(), async (fake) => {
      fake.streams[0]!.onstatus("offline");
      await vi.advanceTimersByTimeAsync(1_900);
      vi.mocked(fake.client.listReviews).mockResolvedValue(listedAt(4));
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.client.getReview).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(1_999);
      expect(fake.client.getReview).toHaveBeenCalledTimes(3);
      expect(fake.streams).toHaveLength(1);

      fake.set(revised([], { cursor: 9 }));
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.client.getReview).toHaveBeenCalledTimes(4);
      expect(fake.streams[1]).toMatchObject({ cursor: 9, closed: false });
    }, { listed: 3 });
  });

  it("shows a list 404 as an error and treats an individual review 404 as missing", async () => {
    let available = false;
    const client = createReviewClient(async (path) => available && path === "/api/reviews?includeArchived=true"
      ? Response.json([])
      : Response.json({ error: { message: "Not found" } }, { status: 404 }));
    render(Shell, { client, now: NOW });

    expect((await screen.findByRole("alert")).textContent).toContain("Could not load the review list: Not found");
    const sidebar = within(screen.getByRole("complementary", { name: "Reviews" }));
    expect(sidebar.getByText("Review list unavailable.")).toBeTruthy();
    expect(sidebar.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText(/Nothing is waiting for you/)).toBeNull();
    expect(await client.getReview("gone")).toBeNull();

    available = true;
    window.dispatchEvent(new Event("focus"));
    await screen.findByText(/Nothing is waiting for you/);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  /** Renders the list at `/` as loaded with `listed`, then fails its next refresh. */
  async function failedRefresh(listed: ReviewSummary[]) {
    const fake = fakeClient(stored());
    vi.mocked(fake.client.listReviews).mockResolvedValue(listed);
    render(Shell, { client: fake.client, now: NOW });
    const sidebar = within(screen.getByRole("complementary", { name: "Reviews" }));
    await sidebar.findByText(/waiting · reviews/);
    vi.mocked(fake.client.listReviews).mockRejectedValueOnce(new Error("Sample list failure"));
    window.dispatchEvent(new Event("focus"));
    expect((await screen.findByRole("alert")).textContent).toContain("Sample list failure");
    return sidebar;
  }

  it("stops saying nothing is waiting when a refresh fails after an empty list, until one succeeds", async () => {
    const sidebar = await failedRefresh([]);
    expect(sidebar.getByText("Review list unavailable.")).toBeTruthy();
    expect(sidebar.queryByText("Nothing waiting for you.")).toBeNull();
    expect(sidebar.queryByText(/waiting · reviews/)).toBeNull();
    expect(sidebar.queryByText("0 archived")).toBeNull();
    expect(screen.getByText("The review list could not be refreshed.")).toBeTruthy();
    expect(screen.queryByText(/Nothing is waiting for you/)).toBeNull();

    window.dispatchEvent(new Event("focus"));
    await sidebar.findByText("Nothing waiting for you.");
    expect(sidebar.queryByText("Review list unavailable.")).toBeNull();
    expect(sidebar.getByText("0 archived")).toBeTruthy();
    expect(screen.getByText(/Nothing is waiting for you/)).toBeTruthy();
  });

  it("keeps the reviews it has when a refresh fails", async () => {
    const sidebar = await failedRefresh(SUMMARIES);
    expect(sidebar.getByText("Approve the sample rollout plan")).toBeTruthy();
    expect(sidebar.getByText("Rename the sample flag")).toBeTruthy();
    expect(sidebar.queryByText("Review list unavailable.")).toBeNull();
    expect(sidebar.getByText(/2 waiting · reviews/)).toBeTruthy();
    await fireEvent.input(sidebar.getByRole("textbox", { name: "Filter reviews" }), { target: { value: "no such review" } });
    expect(sidebar.queryByText("Review list unavailable.")).toBeNull();
    expect(sidebar.getAllByText("No match.")).toHaveLength(2);
  });
});

describe("routes", () => {
  it("round-trips review IDs the daemon marks", () => {
    for (const id of ["plain", ".", "..", "~tilde", "a/b c", "naïve"]) {
      expect(parseRoute(new URL(reviewPath(id), "http://127.0.0.1").pathname)).toEqual({ kind: "review", reviewId: id });
    }
    expect(parseRoute("/")).toEqual({ kind: "home" });
    expect(parseRoute("/r/")).toEqual({ kind: "unknown" });
    expect(parseRoute("/r/%E0%A4%A")).toEqual({ kind: "unknown" });
  });
});
