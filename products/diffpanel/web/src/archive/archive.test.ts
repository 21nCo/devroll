import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReviewClient, type ArchiveClient, type ReviewClient, type ReviewSummary, type StoredReview } from "../lib/api";
import { formatDay } from "../lib/review";
import { ARCHIVE_PATH, parseRoute } from "../lib/route";
import Shell from "../shell/Shell.svelte";
import ArchivedBanner from "./ArchivedBanner.svelte";
import ArchivePage from "./ArchivePage.svelte";
import { archivedRows, filterRows, seriesCards } from "./model";

const sample = { id: "sample-weekly", title: "Sample weekly" };

function summary(reviewId: string, title: string, fields: Partial<ReviewSummary> = {}): ReviewSummary {
  return {
    reviewId, revision: 1, title, state: "submitted", createdAt: "2026-11-01T09:00:00Z", submittedAt: "2026-11-02T09:00:00Z",
    decisionItems: 2, url: `/r/${reviewId}`, apiUrl: `/api/reviews/${reviewId}`, ...fields,
  };
}

function reportRequest(reviewId: string, title: string, reports: string[]): ReviewRequest {
  return {
    schema: "diffpanel.review/1", reviewId, revision: 1, title, createdAt: "2026-11-01T09:00:00Z",
    ask: "Read the sample.", requestedBy: { agent: "example-agent" }, groups: [],
    ...(reports.length > 1 ? { bundle: { title, main: reports[0]! } } : {}),
    items: reports.map((id, index) => ({
      type: "report", id, title: `${title} ${id}`, ...(index > 0 ? { parent: reports[0] } : {}),
      blocks: [{ type: "text", text: "Sample text." }],
    })) as unknown as ReviewRequest["items"],
  };
}

function decisionItem(id: string) {
  return {
    type: "decision", id, title: `Sample decision ${id}`, summary: "Sample choice.",
    basis: [], actions: [{ id: "accept", label: "Accept" }], recommended: "accept",
    comment: { placeholder: "", requiredFor: [] },
  } as unknown as ReviewRequest["items"][number];
}

function stored(request: ReviewRequest, readAt?: string): StoredReview {
  const decisions = createReviewDecisions(request, "0".repeat(64));
  const reports = request.items
    .filter((item) => item.type === "report")
    .map((item) => ({ itemId: item.id, ...(readAt ? { readAt } : {}) }));
  return { request, decisions: { ...decisions, reports } as StoredReview["decisions"], progress: [], replies: [], cursor: 0 };
}

/** One of each kind: a review you archived, a report and a report set archived automatically, and a live series run. */
function library(): ReviewSummary[] {
  return [
    summary("review-one", "Sample review one", { archivedAt: "2026-12-10T09:00:00Z", archivedBy: "owner" }),
    summary("report-one", "Sample report one", {
      decisionItems: 0, submittedAt: null, series: sample, archivedAt: "2026-12-12T09:00:00Z", archivedBy: "auto",
    }),
    summary("set-one", "Sample report set", { decisionItems: 0, submittedAt: null, archivedAt: "2026-12-11T09:00:00Z", archivedBy: "auto" }),
    summary("report-two", "Sample report two", { decisionItems: 0, submittedAt: null, series: sample, state: "open" }),
    summary("review-two", "Sample review two", { state: "open", submittedAt: null }),
  ];
}

const details: Record<string, StoredReview> = {
  "report-one": stored(reportRequest("report-one", "Sample report one", ["main"]), "2026-11-05T09:00:00Z"),
  "set-one": stored(reportRequest("set-one", "Sample report set", ["main", "part"]), "2026-11-06T09:00:00Z"),
};

function fakeClient(reviews = library()) {
  let list = reviews;
  const restore = (match: (review: ReviewSummary) => boolean) => {
    const reviewIds = list.filter((review) => review.archivedAt && match(review)).map((review) => review.reviewId);
    list = list.map((review) => (match(review) ? { ...review, archivedAt: undefined, archivedBy: undefined } : review));
    return reviewIds;
  };
  const client = {
    listReviews: vi.fn(async ({ includeArchived = false } = {}) => (includeArchived ? list : list.filter((review) => !review.archivedAt))),
    getReview: vi.fn(async (reviewId: string) => details[reviewId] ?? null),
    watch: () => () => {},
    unarchiveReview: vi.fn(async (reviewId: string) => {
      restore((review) => review.reviewId === reviewId);
    }),
    unarchiveSeries: vi.fn(async (seriesId: string) => ({ reviewIds: restore((review) => review.series?.id === seriesId) })),
  } satisfies ReviewClient & Pick<ArchiveClient, "unarchiveReview" | "unarchiveSeries">;
  return client;
}

const table = () => screen.getByRole("table", { name: "Archived items" });
const titles = () => within(table()).queryAllByRole("button", { name: /^Sample/ }).map((button) => button.textContent);

afterEach(cleanup);

describe("archive model", () => {
  it("lists archived reviews only, newest archived first, with the kind and done date their details give", () => {
    const rows = archivedRows(library(), new Map(Object.entries(details)));
    expect(rows.map(({ reviewId, kind, doneAt, by }) => ({ reviewId, kind, doneAt, by }))).toEqual([
      { reviewId: "report-one", kind: "report", doneAt: "2026-11-05T09:00:00Z", by: "auto" },
      { reviewId: "set-one", kind: "bundle", doneAt: "2026-11-06T09:00:00Z", by: "auto" },
      { reviewId: "review-one", kind: "review", doneAt: "2026-11-02T09:00:00Z", by: "owner" },
    ]);
  });

  it("calls a bundle with decision items a report set, and requires both submission and read reports for done", () => {
    const base = reportRequest("review-one", "Sample review one", ["main", "part"]);
    const request: ReviewRequest = { ...base, items: [decisionItem("dec-1"), ...base.items] };
    const unread = archivedRows(library(), new Map([["review-one", stored(request)]]));
    expect(unread.find((row) => row.reviewId === "review-one")).toMatchObject({ kind: "bundle", doneAt: null });
    const readEarlier = archivedRows(library(), new Map([["review-one", stored(request, "2026-11-01T09:00:00Z")]]));
    expect(readEarlier.find((row) => row.reviewId === "review-one")).toMatchObject({ kind: "bundle", doneAt: "2026-11-02T09:00:00Z" });
    const readLater = archivedRows(library(), new Map([["review-one", stored(request, "2026-11-09T09:00:00Z")]]));
    expect(readLater.find((row) => row.reviewId === "review-one")).toMatchObject({ kind: "bundle", doneAt: "2026-11-09T09:00:00Z" });
  });

  it("shows the later of submission and the final report read for mixed requests, or null while incomplete", () => {
    const mixedSummary = summary("mixed-one", "Sample mixed review", {
      decisionItems: 1,
      submittedAt: "2026-01-10T00:00:00Z",
      archivedAt: "2026-03-25T00:00:00Z",
      archivedBy: "auto",
    });
    const base = reportRequest("mixed-one", "Sample mixed review", ["rep-1"]);
    const request: ReviewRequest = { ...base, items: [decisionItem("dec-1"), ...base.items] };

    // Submitted Jan 10, final report read Feb 20 -> Done is Feb 20 (never the archive time).
    const readAfterSubmit = stored(request, "2026-02-20T00:00:00Z");
    expect(archivedRows([mixedSummary], new Map([["mixed-one", readAfterSubmit]]))[0]).toMatchObject({
      kind: "review",
      doneAt: "2026-02-20T00:00:00Z",
    });

    // Submitted Jan 10, report read Jan 5 -> Done is Jan 10.
    const readBeforeSubmit = stored(request, "2026-01-05T00:00:00Z");
    expect(archivedRows([mixedSummary], new Map([["mixed-one", readBeforeSubmit]]))[0]?.doneAt).toBe("2026-01-10T00:00:00Z");

    // Submitted Jan 10, report still unread -> Done is null.
    const unreadReport = stored(request);
    expect(archivedRows([mixedSummary], new Map([["mixed-one", unreadReport]]))[0]?.doneAt).toBeNull();

    // Not submitted yet even though all reports are read -> Done is null.
    const openMixed = { ...mixedSummary, state: "open" as const, submittedAt: null };
    expect(archivedRows([openMixed], new Map([["mixed-one", readAfterSubmit]]))[0]?.doneAt).toBeNull();
  });

  it("gives a report with an unread part no done date", () => {
    const unread = stored(reportRequest("set-one", "Sample report set", ["main", "part"]));
    unread.decisions.reports = [{ itemId: "main", readAt: "2026-11-06T09:00:00Z" }, { itemId: "part" }] as typeof unread.decisions.reports;
    expect(archivedRows(library(), new Map([["set-one", unread]])).find((row) => row.reviewId === "set-one")?.doneAt).toBeNull();
  });

  it("filters by kind, by who archived and by a search over the title and series title", () => {
    const rows = archivedRows(library(), new Map(Object.entries(details)));
    expect(filterRows(rows, { kind: "bundle" }).map((row) => row.reviewId)).toEqual(["set-one"]);
    expect(filterRows(rows, { by: "owner" }).map((row) => row.reviewId)).toEqual(["review-one"]);
    expect(filterRows(rows, { query: " SAMPLE WEEKLY " }).map((row) => row.reviewId)).toEqual(["report-one"]);
    expect(filterRows(rows, { kind: "chapters" })).toEqual([]);
  });

  it("matches secondary series titles in search using the same memberships as series cards", () => {
    const second = { id: "sample-digest", title: "Sample digest" };
    const multi: ReviewRequest = {
      schema: "diffpanel.review/1", reviewId: "set-one", revision: 1, title: "Sample report set", createdAt: "2026-11-01T09:00:00Z",
      ask: "Read the sample.", requestedBy: { agent: "example-agent" }, groups: [],
      items: [
        { type: "report", id: "a", title: "First", report: { format: "markdown", body: "a", series: sample, instanceDate: "2026-11-01" } },
        { type: "report", id: "b", title: "Second", report: { format: "markdown", body: "b", series: second, instanceDate: "2026-11-01" } },
      ] as unknown as ReviewRequest["items"],
    };
    const rows = archivedRows(library(), new Map([["set-one", stored(multi)]]));
    expect(filterRows(rows, { query: "digest" }).map((row) => row.reviewId)).toEqual(["set-one"]);
  });

  it("counts the archived runs of each series, including secondary dated series from loaded details", () => {
    expect(seriesCards(library())).toEqual([{ id: sample.id, title: sample.title, archived: 1 }]);
    const second = { id: "sample-digest", title: "Sample digest" };
    const multi: ReviewRequest = {
      schema: "diffpanel.review/1", reviewId: "set-one", revision: 1, title: "Sample report set", createdAt: "2026-11-01T09:00:00Z",
      ask: "Read the sample.", requestedBy: { agent: "example-agent" }, groups: [],
      items: [
        { type: "report", id: "a", title: "First", report: { format: "markdown", body: "a", series: sample, instanceDate: "2026-11-01" } },
        { type: "report", id: "b", title: "Second", report: { format: "markdown", body: "b", series: sample, instanceDate: "2026-11-02" } },
        { type: "report", id: "c", title: "Third", report: { format: "markdown", body: "c", series: second, instanceDate: "2026-11-01" } },
        { type: "report", id: "d", title: "Undated", report: { format: "markdown", body: "d", series: { id: "undated", title: "Undated" } } },
      ] as unknown as ReviewRequest["items"],
    };
    expect(seriesCards(library(), new Map([["set-one", stored(multi)]]))).toEqual([
      { id: second.id, title: second.title, archived: 1 },
      { id: sample.id, title: sample.title, archived: 2 },
    ]);
  });

  it("keeps a zero-item review as a review and ignores details from another revision", () => {
    const emptyReview = summary("empty-one", "Sample empty", { decisionItems: 0, archivedAt: "2026-12-10T09:00:00Z", archivedBy: "owner" });
    const emptyRequest: ReviewRequest = {
      schema: "diffpanel.review/1", reviewId: "empty-one", revision: 1, title: "Sample empty",
      createdAt: "2026-11-01T09:00:00Z", ask: "Check.", requestedBy: { agent: "example-agent" }, groups: [], items: [],
    };
    expect(archivedRows([emptyReview], new Map([["empty-one", stored(emptyRequest)]]))[0]?.kind).toBe("review");
    const staleDetail = stored({ ...reportRequest("set-one", "Sample report set", ["main", "part"]), revision: 2 }, "2026-11-06T09:00:00Z");
    expect(archivedRows(library(), new Map([["set-one", staleDetail]])).find((row) => row.reviewId === "set-one")).toMatchObject({
      kind: "report", doneAt: null,
    });
  });
});

describe("Archive page", () => {
  it("opens at its route", async () => {
    expect(parseRoute(ARCHIVE_PATH)).toEqual({ kind: "archive" });
    expect(parseRoute(`${ARCHIVE_PATH}/x`)).toEqual({ kind: "unknown" });
    history.replaceState(null, "", ARCHIVE_PATH);
    render(Shell, { client: fakeClient() });
    expect(await screen.findByRole("heading", { name: "Archived reviews and reports" })).toBeTruthy();
    await waitFor(() => expect(titles()).toHaveLength(3));
    history.replaceState(null, "", "/");
  });

  it("asks the daemon for archived reviews", async () => {
    const fetcher = vi.fn(async () => new Response("[]", { status: 200 }));
    await createReviewClient(fetcher as unknown as typeof fetch).listReviews({ includeArchived: true });
    expect(fetcher).toHaveBeenCalledWith("/api/reviews?includeArchived=true", expect.anything());
  });

  it("shows each archived item's title, kind, done and archived dates, with an auto badge", async () => {
    render(ArchivePage, { client: fakeClient(), onopen: () => {} });
    await waitFor(() => expect(within(table()).getAllByText("Report set")).toHaveLength(1));
    const row = within(table()).getByRole("button", { name: "Sample report one" }).closest("[role=row]") as HTMLElement;
    expect(within(row).getByText("Report")).toBeTruthy();
    expect(within(row).getByText("Sample weekly series")).toBeTruthy();
    expect(within(row).getByText(formatDay("2026-11-05T09:00:00Z"))).toBeTruthy();
    expect(within(row).getByText("auto")).toBeTruthy();
    const owner = within(table()).getByRole("button", { name: "Sample review one" }).closest("[role=row]") as HTMLElement;
    expect(within(owner).queryByText("auto")).toBeNull();
    expect(screen.getByText("3 items")).toBeTruthy();
  });

  it("narrows the table by search, kind and who archived it", async () => {
    render(ArchivePage, { client: fakeClient(), onopen: () => {} });
    await waitFor(() => expect(titles()).toHaveLength(3));
    await fireEvent.input(screen.getByRole("textbox", { name: "Search the archive" }), { target: { value: "report" } });
    expect(titles()).toEqual(["Sample report one", "Sample report set"]);
    await fireEvent.input(screen.getByRole("textbox", { name: "Search the archive" }), { target: { value: "" } });
    await fireEvent.click(within(screen.getByRole("group", { name: "Archived by" })).getByRole("button", { name: "You" }));
    expect(titles()).toEqual(["Sample review one"]);
    await fireEvent.click(within(screen.getByRole("group", { name: "Archived by" })).getByRole("button", { name: "Auto" }));
    await waitFor(() => expect(within(table()).getAllByText("Report set")).toHaveLength(1));
    await fireEvent.click(within(screen.getByRole("group", { name: "Kind" })).getByRole("button", { name: "Report sets" }));
    expect(titles()).toEqual(["Sample report set"]);
    await fireEvent.click(within(screen.getByRole("group", { name: "Kind" })).getByRole("button", { name: "Reviews" }));
    expect(screen.getByText("No archived item matches.")).toBeTruthy();
  });

  it("shows an empty state for chapter reviews, which the archive does not list yet", async () => {
    render(ArchivePage, { client: fakeClient(), onopen: () => {} });
    await waitFor(() => expect(titles()).toHaveLength(3));
    await fireEvent.click(within(screen.getByRole("group", { name: "Kind" })).getByRole("button", { name: "Chapter reviews" }));
    expect(titles()).toEqual([]);
    expect(screen.getByText("Chapter review runs are not listed in the archive yet.")).toBeTruthy();
  });

  it("opens an archived item from its title", async () => {
    const onopen = vi.fn();
    render(ArchivePage, { client: fakeClient(), onopen });
    await fireEvent.click(await within(table()).findByRole("button", { name: "Sample review one" }));
    expect(onopen).toHaveBeenCalledWith("review-one");
  });

  it("puts a restored item back in its list", async () => {
    history.replaceState(null, "", ARCHIVE_PATH);
    const client = fakeClient();
    render(Shell, { client });
    await waitFor(() => expect(titles()).toHaveLength(3));
    const sidebar = screen.getByRole("navigation", { name: /reviews/i });
    expect(within(sidebar).queryByText("Sample review one")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Restore Sample review one" }));
    expect(client.unarchiveReview).toHaveBeenCalledWith("review-one");
    await waitFor(() => expect(titles()).toEqual(["Sample report one", "Sample report set"]));
    expect(await within(sidebar).findByText("Sample review one")).toBeTruthy();
    history.replaceState(null, "", "/");
  });

  it("says when a restore fails and keeps the row", async () => {
    const client = fakeClient();
    client.unarchiveReview.mockRejectedValueOnce(new Error("Sample failure"));
    render(ArchivePage, { client, onopen: () => {} });
    await fireEvent.click(await screen.findByRole("button", { name: "Restore Sample review one" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not restore it: Sample failure");
    expect(titles()).toContain("Sample review one");
  });

  it("coalesces overlapping restore reloads so an earlier snapshot cannot put a restored row back", async () => {
    const list = library();
    let resolveFirstReload!: (rows: ReviewSummary[]) => void;
    let calls = 0;
    const restored = new Set<string>();
    const current = () => list.map((row) => (restored.has(row.reviewId) ? { ...row, archivedAt: undefined, archivedBy: undefined } : row));
    const client = {
      listReviews: vi.fn(() => {
        calls += 1;
        if (calls === 1) return Promise.resolve(current());
        if (calls === 2) return new Promise<ReviewSummary[]>((resolve) => { resolveFirstReload = resolve; });
        return Promise.resolve(current());
      }),
      getReview: vi.fn(async (reviewId: string) => details[reviewId] ?? null),
      unarchiveReview: vi.fn(async (reviewId: string) => { restored.add(reviewId); }),
      unarchiveSeries: vi.fn(async () => ({ reviewIds: [] })),
    };
    render(ArchivePage, { client, onopen: () => {} });
    await waitFor(() => expect(titles()).toHaveLength(3));
    const staleSnapshot = list.map((row) => (row.reviewId === "review-one" ? { ...row, archivedAt: undefined, archivedBy: undefined } : row));
    await fireEvent.click(screen.getByRole("button", { name: "Restore Sample review one" }));
    await waitFor(() => expect(calls).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: "Restore Sample report set" }));
    resolveFirstReload(staleSnapshot);
    await waitFor(() => expect(calls).toBe(3));
    expect(titles()).toEqual(["Sample report one"]);
  });

  it("applies a restore locally when the refresh after it fails, and lets the user retry", async () => {
    const client = fakeClient();
    render(ArchivePage, { client, onopen: () => {} });
    await waitFor(() => expect(titles()).toHaveLength(3));
    client.listReviews.mockRejectedValueOnce(new Error("Daemon busy"));
    await fireEvent.click(screen.getByRole("button", { name: "Restore Sample review one" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load the archive: Daemon busy");
    expect(titles()).toEqual(["Sample report one", "Sample report set"]);
    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(titles()).toEqual(["Sample report one", "Sample report set"]);
  });

  it("stops starting detail loads once the Archive page unmounts", async () => {
    const many = Array.from({ length: 8 }, (_, index) =>
      summary(`r-${index}`, `Sample item ${index}`, { archivedAt: `2026-12-1${index % 9}T09:00:00Z`, archivedBy: "owner" }),
    );
    const resolvers: Array<() => void> = [];
    const client = {
      listReviews: vi.fn(async () => many),
      getReview: vi.fn(() => new Promise<StoredReview | null>((resolve) => { resolvers.push(() => resolve(null)); })),
    };
    const { unmount } = render(ArchivePage, { client, onopen: () => {} });
    await waitFor(() => expect(client.getReview).toHaveBeenCalledTimes(4));
    unmount();
    for (const resolve of resolvers) resolve();
    await Promise.resolve();
    expect(client.getReview).toHaveBeenCalledTimes(4);
  });

  it("refreshes report read receipts on reload even when the revision stays the same", async () => {
    const unread = stored(reportRequest("set-one", "Sample report set", ["main", "part"]));
    const read = stored(reportRequest("set-one", "Sample report set", ["main", "part"]), "2026-11-08T09:00:00Z");
    const client = fakeClient();
    let currentDetail = unread;
    client.getReview.mockImplementation(async (id: string) => (id === "set-one" ? currentDetail : details[id] ?? null));
    render(ArchivePage, { client, onopen: () => {} });
    await waitFor(() => expect(within(table()).getAllByText("Report set")).toHaveLength(1));
    const setRow = () => within(table()).getByRole("button", { name: "Sample report set" }).closest("[role=row]") as HTMLElement;
    expect(within(setRow()).getByText("—")).toBeTruthy();
    currentDetail = read;
    await fireEvent.click(screen.getByRole("button", { name: "Restore Sample review one" }));
    await waitFor(() => expect(within(setRow()).getByText(formatDay("2026-11-08T09:00:00Z"))).toBeTruthy());
  });

  it("refreshes report read receipts on reload for mixed reviews even when the revision stays the same", async () => {
    const mixedBase = reportRequest("review-one", "Sample review one", ["rep-1"]);
    const mixedRequest: ReviewRequest = { ...mixedBase, items: [decisionItem("dec-1"), ...mixedBase.items] };
    const unread = stored(mixedRequest);
    const readLater = stored(mixedRequest, "2026-11-09T09:00:00Z");
    const client = fakeClient();
    let currentMixed = unread;
    client.getReview.mockImplementation(async (id: string) => (id === "review-one" ? currentMixed : details[id] ?? null));
    render(ArchivePage, { client, onopen: () => {} });
    const reviewRow = () => within(table()).getByRole("button", { name: "Sample review one" }).closest("[role=row]") as HTMLElement;
    await waitFor(() => expect(within(reviewRow()).getByText("—")).toBeTruthy());
    currentMixed = readLater;
    await fireEvent.click(screen.getByRole("button", { name: "Restore Sample report set" }));
    await waitFor(() => expect(within(reviewRow()).getByText(formatDay("2026-11-09T09:00:00Z"))).toBeTruthy());
  });

  it.each([
    { name: "unread", readAt: undefined, done: "—" },
    { name: "read after submission", readAt: "2026-11-09T09:00:00Z", done: formatDay("2026-11-09T09:00:00Z") },
  ])("shows no Done date for a mixed review until its detail loads, with its report $name", async ({ readAt, done }) => {
    const base = reportRequest("mixed-one", "Sample mixed review", ["rep-1"]);
    const detail = stored({ ...base, items: [decisionItem("dec-1"), ...base.items] }, readAt);
    let failDetail!: (error: Error) => void;
    const getReview = vi.fn<(id: string) => Promise<StoredReview | null>>()
      .mockImplementationOnce(() => new Promise((_, reject) => { failDetail = reject; }))
      .mockResolvedValue(detail);
    const client = {
      listReviews: vi.fn(async () => [summary("mixed-one", "Sample mixed review", { archivedAt: "2026-12-11T09:00:00Z", archivedBy: "owner" })]),
      getReview,
    };
    render(ArchivePage, { client, onopen: () => {} });
    const doneCell = () => within(table()).getByRole("button", { name: "Sample mixed review" })
      .closest("[role=row]")!.querySelector("[data-label=Done]")!.textContent;
    await waitFor(() => expect(getReview).toHaveBeenCalledTimes(1));
    expect(doneCell()).toBe("—");
    failDetail(new Error("Detail timeout"));
    const retry = await screen.findByRole("button", { name: "Retry details" });
    expect(doneCell()).toBe("—");
    await fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry details" })).toBeNull());
    expect(doneCell()).toBe(done);
  });

  it.each([
    { name: "is missing", revision: null },
    { name: "is on another revision", revision: 2 },
  ])("shows no Done date when the detail $name", async ({ revision }) => {
    const request = reportRequest("mixed-one", "Sample mixed review", ["rep-1"]);
    const getReview = vi.fn(async () => (revision === null ? null : stored({ ...request, revision }, "2026-11-09T09:00:00Z")));
    const client = {
      listReviews: vi.fn(async () => [summary("mixed-one", "Sample mixed review", { archivedAt: "2026-12-11T09:00:00Z", archivedBy: "owner" })]),
      getReview,
    };
    render(ArchivePage, { client, onopen: () => {} });
    await waitFor(() => expect(getReview).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(within(table()).queryByText(formatDay("2026-11-02T09:00:00Z"))).toBeNull();
    expect(within(table()).getByText("—")).toBeTruthy();
  });

  it("keeps compact labels and metadata cells for Kind, Done, Archived and auto on each row", async () => {
    render(ArchivePage, { client: fakeClient(), onopen: () => {} });
    await waitFor(() => expect(within(table()).getAllByText("Report set")).toHaveLength(1));
    const row = within(table()).getByRole("button", { name: "Sample report one" }).closest("[role=row]") as HTMLElement;
    const cells = within(row).getAllByRole("cell");
    expect(cells).toHaveLength(5);
    expect(cells[1]?.textContent?.trim()).toBe("Report");
    expect(cells[2]?.getAttribute("data-label")).toBe("Done");
    expect(cells[3]?.getAttribute("data-label")).toBe("Archived");
    expect(within(cells[3]!).getByText("auto")).toBeTruthy();
  });

  it("keeps unresolved details out of specific kind filters while loading and retries failed details", async () => {
    let resolveSet!: (detail: StoredReview | null) => void;
    let setCalls = 0;
    const client = {
      listReviews: vi.fn(async () => [summary("set-one", "Sample report set", { decisionItems: 0, submittedAt: null, archivedAt: "2026-12-11T09:00:00Z", archivedBy: "auto" })]),
      getReview: vi.fn(() => {
        setCalls += 1;
        if (setCalls === 1) return new Promise<StoredReview | null>((resolve) => { resolveSet = resolve; });
        if (setCalls === 2) return Promise.reject(new Error("Detail timeout"));
        return Promise.resolve(details["set-one"]!);
      }),
    };
    render(ArchivePage, { client, onopen: () => {} });
    await waitFor(() => expect(titles()).toEqual(["Sample report set"]));
    await fireEvent.click(within(screen.getByRole("group", { name: "Kind" })).getByRole("button", { name: "Reports" }));
    expect(titles()).toEqual([]);
    expect(screen.getByText("Loading…")).toBeTruthy();
    resolveSet(null);
    await waitFor(() => expect(titles()).toEqual(["Sample report set"]));

    // Also test a detail failure + Retry details flow.
    cleanup();
    render(ArchivePage, { client, onopen: () => {} });
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry details" })).toBeTruthy());
    await fireEvent.click(within(screen.getByRole("group", { name: "Kind" })).getByRole("button", { name: "Report sets" }));
    expect(titles()).toEqual([]);
    expect(screen.getByText("Some item details could not be loaded.")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Retry details" }));
    await waitFor(() => expect(titles()).toEqual(["Sample report set"]));
  });

  it("moves keyboard focus to the next restore button and then search after a row restore removes its button", async () => {
    const client = fakeClient([
      summary("review-one", "Sample review one", { archivedAt: "2026-12-12T09:00:00Z", archivedBy: "owner" }),
      summary("review-two", "Sample review two", { archivedAt: "2026-12-11T09:00:00Z", archivedBy: "owner" }),
    ]);
    render(ArchivePage, { client, onopen: () => {} });
    const first = await screen.findByRole("button", { name: "Restore Sample review one" });
    first.focus();
    await fireEvent.click(first);
    await waitFor(() => expect(titles()).toEqual(["Sample review two"]));
    const second = screen.getByRole("button", { name: "Restore Sample review two" });
    expect(document.activeElement).toBe(second);
    await fireEvent.click(second);
    await waitFor(() => expect(titles()).toEqual([]));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Search the archive" }));
  });

  it("reloads a remounted Archive page when a restore started before navigation finishes", async () => {
    let finishRestore!: () => void;
    let list = library();
    const client = {
      listReviews: vi.fn(async ({ includeArchived = false } = {}) => (includeArchived ? list : list.filter((row) => !row.archivedAt))),
      getReview: vi.fn(async (reviewId: string) => details[reviewId] ?? null),
      watch: () => () => {},
      unarchiveReview: vi.fn((reviewId: string) => new Promise<void>((resolve) => {
        finishRestore = () => {
          list = list.map((row) => (row.reviewId === reviewId ? { ...row, archivedAt: undefined, archivedBy: undefined } : row));
          resolve();
        };
      })),
    };
    history.replaceState(null, "", ARCHIVE_PATH);
    render(Shell, { client });
    await waitFor(() => expect(titles()).toHaveLength(3));
    await fireEvent.click(screen.getByRole("button", { name: "Restore Sample review one" }));
    // Leave Archive before the restore commits, then come back to a fresh ArchivePage instance.
    history.pushState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Archived reviews and reports" })).toBeNull());
    history.pushState(null, "", ARCHIVE_PATH);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(titles()).toContain("Sample review one"));
    finishRestore();
    await waitFor(() => expect(titles()).not.toContain("Sample review one"));
    history.replaceState(null, "", "/");
  });
});

describe("Archive side cards", () => {
  it("restores every archived run of a series from the Series card", async () => {
    const client = fakeClient();
    const onchange = vi.fn();
    render(ArchivePage, { client, onopen: () => {}, onchange });
    const card = (await screen.findByRole("heading", { name: "Series" })).closest("section") as HTMLElement;
    await waitFor(() => expect(within(card).getByText("1 archived")).toBeTruthy());
    await fireEvent.click(within(card).getByRole("button", { name: "Restore all of Sample weekly" }));
    expect(client.unarchiveSeries).toHaveBeenCalledWith(sample.id);
    await waitFor(() => expect(within(card).getByText("0 archived")).toBeTruthy());
    expect(within(card).queryByRole("button", { name: /Restore all/ })).toBeNull();
    expect(titles()).not.toContain("Sample report one");
    expect(onchange).toHaveBeenCalled();
  });

  it("shows the auto-archive rule from the host settings and how many items it archived", async () => {
    render(ArchivePage, { client: fakeClient(), onopen: () => {}, loadSettings: async () => ({ autoArchiveDays: 14 }) });
    const card = (await screen.findByRole("heading", { name: "Auto-archive" })).closest("section") as HTMLElement;
    await waitFor(() => expect(within(card).getByText("After 14 days")).toBeTruthy());
    expect(within(card).getByText(/archive 14 days after they are done/)).toBeTruthy();
    expect(within(card).getByText("2 archived automatically.")).toBeTruthy();
  });

  it("says Never when auto-archive is off", async () => {
    render(ArchivePage, { client: fakeClient(), onopen: () => {}, loadSettings: async () => ({ autoArchiveDays: null }) });
    expect(await screen.findByText("Never")).toBeTruthy();
    expect(screen.getByText(/Nothing archives on its own/)).toBeTruthy();
  });

  it("resolves series archived counts via getSeries before enabling Restore all and retries on failure", async () => {
    let seriesCalls = 0;
    const base = fakeClient();
    const client = {
      ...base,
      getSeries: vi.fn(async (seriesId: string) => {
        seriesCalls += 1;
        if (seriesCalls === 1) throw new Error("Series unavailable");
        return {
          id: seriesId,
          title: sample.title,
          instances: [
            { reviewId: "report-one", itemId: "main", title: "One", date: "2026-11-01", archivedAt: "2026-12-12T09:00:00Z" },
            { reviewId: "set-one", itemId: "main", title: "Two", date: "2026-11-02", archivedAt: "2026-12-11T09:00:00Z" },
          ],
        };
      }),
    };
    render(ArchivePage, { client, onopen: () => {} });
    const card = (await screen.findByRole("heading", { name: "Series" })).closest("section") as HTMLElement;
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry series" })).toBeTruthy());
    expect((within(card).getByRole("button", { name: "Restore all of Sample weekly" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Retry series" }));
    await waitFor(() => expect(within(card).getByText("2 archived")).toBeTruthy());
    expect((within(card).getByRole("button", { name: "Restore all of Sample weekly" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("ArchivedBanner", () => {
  it("says who archived it and restores it", async () => {
    const onrestore = vi.fn(async () => {});
    render(ArchivedBanner, { archivedAt: "2026-12-10T09:00:00Z", archivedBy: "owner", onrestore });
    expect(screen.getByRole("status").textContent).toContain(`Archived ${formatDay("2026-12-10T09:00:00Z")} by you.`);
    await fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect(onrestore).toHaveBeenCalledOnce();
  });

  it("names the elapsed days from timestamps when doneAt is known", () => {
    render(ArchivedBanner, {
      archivedAt: "2026-12-10T09:00:00Z", archivedBy: "auto", doneAt: "2026-10-26T09:00:00Z", onrestore: async () => {},
    });
    expect(screen.getByRole("status").textContent).toContain(`Archived ${formatDay("2026-12-10T09:00:00Z")} automatically, 45 days after it was done.`);
  });

  it("keeps the banner and says why when the restore fails", async () => {
    render(ArchivedBanner, { archivedAt: "2026-12-10T09:00:00Z", archivedBy: "auto", onrestore: async () => { throw new Error("Sample failure"); } });
    expect(screen.getByRole("status").textContent).toContain(`Archived ${formatDay("2026-12-10T09:00:00Z")} automatically.`);
    await fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not restore it: Sample failure");
    expect((screen.getByRole("button", { name: "Restore" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
