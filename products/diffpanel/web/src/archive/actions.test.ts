import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, type HostInfo, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArchiveClient, ReviewClient, ReviewSummary, StoredReview } from "../lib/api";
import { groupReviews } from "../lib/sidebar";
import { createHostClient, type HostClient } from "../settings/api";
import { AutoArchiveSetting } from "../settings/auto-archive.svelte";
import Shell from "../shell/Shell.svelte";

// Synthetic reviews only: the repository is public.
const series = { id: "sample-weekly", title: "Sample weekly" };
const ARCHIVED = { archivedAt: "2026-12-10T09:00:00Z", archivedBy: "owner" as const };

function summary(reviewId: string, title: string, fields: Partial<ReviewSummary> = {}): ReviewSummary {
  return {
    reviewId, revision: 1, title, state: "open", createdAt: "2026-12-01T09:00:00Z", submittedAt: null, decisionItems: 1,
    url: `/r/${reviewId}`, apiUrl: `/api/reviews/${reviewId}`, ...fields,
  };
}

function library(): ReviewSummary[] {
  return [
    summary("review-one", "Sample review one"),
    summary("review-two", "Sample review two", ARCHIVED),
    summary("run-one", "Sample run one", { decisionItems: 0, series }),
    summary("run-two", "Sample run two", { decisionItems: 0, series }),
    summary("done-one", "Sample done one", { state: "submitted", submittedAt: "2026-12-02T09:00:00Z", ...ARCHIVED }),
  ];
}

function stored(entry: ReviewSummary): StoredReview {
  const request = {
    schema: "diffpanel.review/1", reviewId: entry.reviewId, revision: 1, title: entry.title, createdAt: entry.createdAt,
    ask: "Decide the sample.", requestedBy: { agent: "example-agent" }, groups: [{ id: "g", title: "Group" }],
    items: [{
      id: "one", title: "Sample item", group: "g", summary: "A sample.", recommended: "accept", recommendationReason: "It is a test",
      actions: [{ id: "accept", kind: "accept", label: "Accept", outcome: "Accepted" }], comment: { requiredFor: [] }, basis: [],
    }],
  } as unknown as ReviewRequest;
  return { request, decisions: createReviewDecisions(request, "0".repeat(64)), progress: [], replies: [], cursor: 0 };
}

function fakeClient() {
  let list = library();
  const set = (match: (review: ReviewSummary) => boolean, archive: boolean) => {
    list = list.map((review) => (match(review) ? { ...review, archivedAt: undefined, archivedBy: undefined, ...(archive ? ARCHIVED : {}) } : review));
    return { reviewIds: list.filter(match).map(({ reviewId }) => reviewId) };
  };
  return {
    listReviews: vi.fn(async ({ includeArchived = false } = {}) => list.filter((review) => includeArchived || !review.archivedAt)),
    getReview: vi.fn(async (reviewId: string) => {
      const entry = list.find((review) => review.reviewId === reviewId);
      return entry ? stored(entry) : null;
    }),
    watch: vi.fn(() => () => {}),
    archiveReview: vi.fn(async (id: string) => void set(({ reviewId }) => reviewId === id, true)),
    unarchiveReview: vi.fn(async (id: string) => void set(({ reviewId }) => reviewId === id, false)),
    archiveSeries: vi.fn(async (id: string) => set((review) => review.series?.id === id, true)),
    unarchiveSeries: vi.fn(async (id: string) => set((review) => review.series?.id === id, false)),
  } satisfies ReviewClient & ArchiveClient;
}

function fakeHost(autoArchiveDays: number | null = 30) {
  let days = autoArchiveDays;
  const info = { machine: "sample", editors: [], currentEditor: null, scannedAt: "2026-12-01T09:00:00Z" } as unknown as HostInfo;
  return {
    getHost: vi.fn(async () => info),
    getSettings: vi.fn(async () => ({ editor: null, autoArchiveDays: days })),
    rescan: vi.fn(async () => info),
    setEditor: vi.fn(async () => ({ editor: null })),
    getAutoArchive: vi.fn(async () => days),
    setAutoArchive: vi.fn(async (next: number | null) => (days = next)),
    getRepositories: vi.fn(async () => ({ repositories: [] })),
  } satisfies HostClient;
}

function open(path: string, client = fakeClient(), hostClient?: HostClient) {
  history.replaceState(null, "", path);
  render(Shell, { client, hostClient });
  return client;
}

const sidebar = () => within(screen.getByRole("complementary", { name: "Reviews" }));
const bar = async () => within((await screen.findByTestId("progress")).closest<HTMLElement>(".bar")!);
const banner = () => document.querySelector<HTMLElement>(".banner");

beforeEach(() => {
  localStorage.clear();
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
});
afterEach(cleanup);

describe("archived items in the sidebar", () => {
  it("leaves archived items out of every group", () => {
    const groups = groupReviews([...library(), summary("run-old", "Sample old run", { decisionItems: 0, series, ...ARCHIVED })], "", new Date("2026-12-17T12:00:00Z"));
    expect(groups.open.map(({ reviewId }) => reviewId)).toEqual(["review-one"]);
    expect(groups.reports.map(({ editions, reviewIds }) => [editions, reviewIds.length])).toEqual([[2, 2]]);
    expect([...groups.submitted, ...groups.older]).toEqual([]);
  });

  it("ends the list with the Archive entry: how many are archived and the auto-archive rule", async () => {
    open("/", fakeClient(), fakeHost());
    const entry = await sidebar().findByRole("link", { name: /^Archive/ });
    await waitFor(() => expect(entry.textContent).toMatch(/2 archived\s*auto after 30 days/));
    expect(sidebar().queryByText("Sample review two")).toBeNull();
    const links = within(sidebar().getByRole("navigation", { name: "Reviews" })).getAllByRole("link");
    expect(links.at(-1)).toBe(entry);
    await fireEvent.click(entry);
    expect(location.pathname).toBe("/archive");
    expect(await screen.findByRole("heading", { name: "Archived reviews and reports" })).toBeTruthy();
    expect(entry.getAttribute("aria-current")).toBe("page");
  });

  it("keeps the Archive entry in the collapsed rail", async () => {
    open("/");
    await fireEvent.click(await screen.findByRole("button", { name: "Hide the review list" }));
    await fireEvent.click(sidebar().getByRole("link", { name: "Archive" }));
    expect(location.pathname).toBe("/archive");
  });
});

describe("Archive and Restore on a review", () => {
  it("archives and restores the review from its header, keeping focus on the button", async () => {
    const client = open("/r/review-one");
    const archive = await (await bar()).findByRole("button", { name: "Archive" });
    expect(banner()).toBeNull();
    archive.focus();
    await fireEvent.click(archive);
    await waitFor(() => expect(banner()?.textContent).toContain("by you. It stays readable"));
    expect(client.archiveReview).toHaveBeenCalledWith("review-one");
    expect(sidebar().queryByText("Sample review one")).toBeNull();
    const restore = (await bar()).getByRole("button", { name: "Restore" });
    expect(document.activeElement).toBe(restore);
    await fireEvent.click(restore);
    await waitFor(() => expect(banner()).toBeNull());
    expect(client.unarchiveReview).toHaveBeenCalledWith("review-one");
    expect(sidebar().getByText("Sample review one")).toBeTruthy();
    expect((await bar()).queryByRole("button", { name: /series/ })).toBeNull();
  });

  it("shows the banner on an archived review and moves focus to the header after its Restore", async () => {
    open("/r/review-two");
    await waitFor(() => expect(banner()).toBeTruthy());
    const restore = within(banner()!).getByRole("button", { name: "Restore" });
    restore.focus();
    await fireEvent.click(restore);
    await waitFor(() => expect(banner()).toBeNull());
    await waitFor(async () => expect(document.activeElement).toBe((await bar()).getByRole("button", { name: "Archive" })));
  });

  it("archives the whole series from one of its runs", async () => {
    const client = open("/r/run-one");
    await fireEvent.click(await screen.findByRole("button", { name: "Archive the Sample weekly series" }));
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(client.archiveSeries).toHaveBeenCalledWith("sample-weekly");
    expect(sidebar().queryByRole("region", { name: "Reports" })).toBeNull();
    expect(screen.queryByRole("button", { name: /series/ })).toBeNull();
    expect(sidebar().getByText("4 archived")).toBeTruthy();
  });

  it("says why when archiving fails and leaves the review where it was", async () => {
    const client = fakeClient();
    client.archiveReview.mockRejectedValueOnce(new Error("Sample failure"));
    open("/r/review-one", client);
    await fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not archive it: Sample failure");
    expect(banner()).toBeNull();
    expect(sidebar().getByText("Sample review one")).toBeTruthy();
  });

  it("drops a failure once the list shows the change went through", async () => {
    const client = fakeClient();
    const apply = client.archiveReview.getMockImplementation()!;
    client.archiveReview.mockImplementationOnce(async (id) => { await apply(id); throw new Error("Sample lost reply"); });
    open("/r/review-one", client);
    await fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(screen.queryByText(/Could not archive it/)).toBeNull();
  });

  it("says nothing when the reply is lost after the list already shows the change", async () => {
    const client = fakeClient();
    const apply = client.archiveReview.getMockImplementation()!;
    let lose!: () => void;
    client.archiveReview.mockImplementationOnce(async (id) => {
      await apply(id);
      await new Promise<void>((_, reject) => { lose = () => reject(new Error("Sample lost reply")); });
    });
    open("/r/review-one", client);
    await fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(banner()).toBeTruthy());
    lose();
    await waitFor(async () => expect((await bar()).getByRole("button", { name: "Restore" }).getAttribute("aria-disabled")).toBeNull());
    expect(screen.queryByText(/Could not archive it/)).toBeNull();
  });

  it("sends a later restore only after a slow series archive", async () => {
    const client = fakeClient();
    await client.archiveReview("run-two");
    const apply = client.archiveSeries.getMockImplementation()!;
    let finish!: () => void;
    client.archiveSeries.mockImplementationOnce(async (id) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return apply(id);
    });
    open("/r/run-one", client);
    await fireEvent.click(await screen.findByRole("button", { name: "Archive the Sample weekly series" }));
    history.pushState(null, "", "/r/run-two");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(banner()).toBeTruthy());
    await fireEvent.click(within(banner()!).getByRole("button", { name: "Restore" }));
    expect(client.unarchiveReview).not.toHaveBeenCalled();
    finish();
    await waitFor(() => expect(banner()).toBeNull());
    expect(client.unarchiveReview).toHaveBeenCalledWith("run-two");
  });

  it.each([
    ["review-one", "Archive", "archiveReview", "review-one"],
    ["run-two", "Archive the Sample weekly series", "archiveSeries", "sample-weekly"],
    ["review-two", "Restore", "unarchiveReview", "review-two"],
  ] as const)("keeps a waiting change on %s, pressed with %s, when another review opens", async (id, name, method, sent) => {
    const client = fakeClient();
    let finish!: () => void;
    client.archiveReview.mockImplementationOnce(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
    const go = (reviewId: string) => {
      history.pushState(null, "", `/r/${reviewId}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
      return screen.findByRole("heading", { level: 1, name: library().find((entry) => entry.reviewId === reviewId)!.title });
    };
    open("/r/run-one", client);
    await fireEvent.click(await (await bar()).findByRole("button", { name: "Archive" }));
    await go(id);
    const pressed = id === "review-two" ? within(banner()!) : await bar();
    await fireEvent.click(pressed.getByRole("button", { name }));
    await go("done-one");
    client.archiveReview.mockClear();
    finish();
    await waitFor(() => expect(client[method]).toHaveBeenCalledTimes(1));
    expect(client[method]).toHaveBeenCalledWith(sent);
    const others = [client.archiveReview, client.unarchiveReview, client.archiveSeries].filter((call) => call !== client[method]);
    for (const call of others) expect(call).not.toHaveBeenCalled();
  });

  it("sends the change that was pressed when the list has moved on by its turn", async () => {
    const client = fakeClient();
    const apply = client.archiveSeries.getMockImplementation()!;
    let finish!: () => void;
    client.archiveSeries.mockImplementationOnce(async (id) => {
      const covered = await apply(id);
      await new Promise<void>((resolve) => { finish = resolve; });
      return covered;
    });
    open("/r/run-one", client);
    client.listReviews.mockResolvedValueOnce(library());
    await fireEvent.click(await screen.findByRole("button", { name: "Archive the Sample weekly series" }));
    history.pushState(null, "", "/r/run-two");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await screen.findByRole("heading", { level: 1, name: "Sample run two" });
    await fireEvent.click((await bar()).getByRole("button", { name: "Archive" }));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(banner()).toBeTruthy());
    finish();
    await waitFor(() => expect(client.archiveReview).toHaveBeenCalledWith("run-two"));
    expect(client.unarchiveReview).not.toHaveBeenCalled();
  });

  it("runs one archive or restore at a time for a review, from the header or the banner", async () => {
    const client = fakeClient();
    let finish!: () => void;
    client.unarchiveReview.mockImplementationOnce(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
    open("/r/review-two", client);
    await fireEvent.click(await (await bar()).findByRole("button", { name: "Restore" }));
    const other = within(banner()!).getByRole("button", { name: "Restoring…" });
    expect(other.getAttribute("aria-disabled")).toBe("true");
    await fireEvent.click(other);
    expect(client.unarchiveReview).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(within(banner()!).getByRole("button", { name: "Restore" }).getAttribute("aria-disabled")).toBeNull());
  });

  it.each([
    ["review-one", "Archive", true],
    ["review-two", "Restore", false],
    ["run-one", "Archive the Sample weekly series", true],
  ])("shows the change on %s when the list cannot be read again after %s", async (id, name, archived) => {
    const client = open(`/r/${id}`);
    const button = await (await bar()).findByRole("button", { name });
    client.listReviews.mockRejectedValueOnce(new Error("Sample outage"));
    await fireEvent.click(button);
    await waitFor(() => expect(banner() !== null).toBe(archived));
    expect((await bar()).getByRole("button", { name: archived ? "Restore" : "Archive" })).toBeTruthy();
    if (id === "run-one") expect(sidebar().queryByText("Sample run two")).toBeNull();
  });

  it("keeps focus on the banner's Restore when it fails", async () => {
    const client = fakeClient();
    client.unarchiveReview.mockRejectedValueOnce(new Error("Sample failure"));
    open("/r/review-two", client);
    await waitFor(() => expect(banner()).toBeTruthy());
    const restore = within(banner()!).getByRole("button", { name: "Restore" });
    restore.focus();
    await fireEvent.click(restore);
    expect((await screen.findByRole("alert")).textContent).toContain("Sample failure");
    expect(document.activeElement).toBe(restore);
    expect((restore as HTMLButtonElement).disabled).toBe(false);
  });

  it("moves focus to the header when a restore in another window takes the banner away", async () => {
    const client = open("/r/review-two");
    await waitFor(() => expect(banner()).toBeTruthy());
    within(banner()!).getByRole("button", { name: "Restore" }).focus();
    await client.unarchiveReview("review-two");
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(banner()).toBeNull());
    const archive = (await bar()).getByRole("button", { name: "Archive" });
    await waitFor(() => expect(document.activeElement).toBe(archive));
  });

  it("offers the listed series only for the listed revision", async () => {
    const client = fakeClient();
    const read = client.getReview.getMockImplementation()!;
    client.getReview.mockImplementation(async (id) => {
      const found = await read(id);
      return found && { ...found, request: { ...found.request, revision: 2 }, decisions: { ...found.decisions, revision: 2 } };
    });
    open("/r/run-one", client);
    expect(await (await bar()).findByRole("button", { name: "Archive" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /series/ })).toBeNull();
  });

  it("reads the list again, once, for a newer revision that a publish restored", async () => {
    const client = fakeClient();
    const read = client.getReview.getMockImplementation()!;
    open("/r/review-two", client);
    await waitFor(() => expect(banner()).toBeTruthy());
    const reads = client.listReviews.mock.calls.length;
    client.getReview.mockImplementation(async (id) => {
      const found = await read(id);
      return found && { ...found, cursor: 1, request: { ...found.request, revision: 2 }, decisions: { ...found.decisions, revision: 2 } };
    });
    await client.unarchiveReview("review-two");
    const [, , events] = client.watch.mock.calls.at(-1) as unknown as [string, number, { onevent: (event: { kind: string }) => void }];
    events.onevent({ kind: "published" });
    await waitFor(() => expect(banner()).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(client.listReviews.mock.calls.length).toBe(reads + 1);
  });

  it("drops an item restored elsewhere from the open Archive page", async () => {
    const client = open("/archive");
    const page = within(screen.getByRole("main"));
    expect(await page.findByText("Sample review two")).toBeTruthy();
    await waitFor(() => expect(sidebar().getByText("2 archived")).toBeTruthy());
    await client.unarchiveReview("review-two");
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(page.queryByText("Sample review two")).toBeNull());
  });

  it("adds an item archived elsewhere to the open Archive page", async () => {
    const client = open("/archive");
    const page = within(screen.getByRole("main"));
    expect(await page.findByText("Sample review two")).toBeTruthy();
    await waitFor(() => expect(sidebar().getByText("2 archived")).toBeTruthy());
    await client.archiveReview("review-one");
    window.dispatchEvent(new Event("focus"));
    expect(await page.findByText("Sample review one")).toBeTruthy();
  });
});

describe("the auto-archive setting", () => {
  it("offers Never, 14, 30 and 90 days, and saves the choice", async () => {
    const host = fakeHost();
    open("/archive", fakeClient(), host);
    await fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const group = within(await screen.findByRole("radiogroup", { name: "Archive done items after", hidden: true }));
    const radios = group.getAllByRole<HTMLInputElement>("radio", { hidden: true });
    expect(radios.map((radio) => radio.closest("label")?.textContent?.trim())).toEqual(["Never", "14 days", "30 days (recommended)", "90 days"]);
    expect(radios.map((radio) => radio.checked)).toEqual([false, false, true, false]);
    await fireEvent.click(radios[0]!);
    expect(host.setAutoArchive).toHaveBeenCalledWith(null);
    // The sidebar and the open Archive page follow the choice.
    await waitFor(() => expect(sidebar().getByText("auto off")).toBeTruthy());
    expect(within(screen.getByRole("main", { hidden: true })).getAllByText(/Nothing archives on its own/)).toHaveLength(1);
  });

  it("persists through the host settings API, and leaves the setting out when the host does not keep it", async () => {
    let kept: number | null = 30;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") kept = (JSON.parse(String(init.body)) as { autoArchiveDays: number | null }).autoArchiveDays;
      return Response.json({ editor: null, autoArchiveDays: kept });
    });
    const client = createHostClient(fetcher as unknown as typeof fetch);
    await new AutoArchiveSetting(client).set(90);
    expect(fetcher).toHaveBeenLastCalledWith("/api/settings", expect.objectContaining({ method: "PUT", body: '{"autoArchiveDays":90}' }));
    const reopened = new AutoArchiveSetting(client);
    await reopened.refresh();
    expect(reopened.days).toBe(90);

    const older = new AutoArchiveSetting(createHostClient((async () => Response.json({ editor: null })) as unknown as typeof fetch));
    await older.refresh();
    expect(older.canSet).toBe(false);
  });

  it("goes back to the saved choice and says why when a save fails", async () => {
    const setting = new AutoArchiveSetting({ getAutoArchive: async () => 30, setAutoArchive: async () => { throw new Error("Sample failure"); } });
    await setting.refresh();
    await setting.set(14);
    expect(setting.days).toBe(30);
    expect(setting.error).toContain("Sample failure");
  });

  it("drops the failure message once a later read shows the host has the choice", async () => {
    let online = false;
    const setting = new AutoArchiveSetting({
      getAutoArchive: async () => { if (!online) throw new Error("Sample outage"); return null; },
      setAutoArchive: async () => { throw new Error("Sample lost reply"); },
    });
    await setting.set(null);
    expect(setting.error).toBe("Could not save the auto-archive choice. Sample lost reply");
    online = true;
    await setting.refresh();
    expect(setting.days).toBeNull();
    expect(setting.error).toBeNull();
  });

  it("asks the host again when Settings opens after a first read that failed", async () => {
    const host = fakeHost();
    host.getAutoArchive.mockRejectedValueOnce(new Error("Sample outage"));
    open("/", fakeClient(), host);
    await fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("radiogroup", { name: "Archive done items after", hidden: true })).toBeTruthy();
  });

  it("saves one choice at a time and ends on the last one", async () => {
    let release!: () => void;
    const setAutoArchive = vi.fn(async (days: number | null) => days)
      .mockImplementationOnce((days) => new Promise((resolve) => { release = () => resolve(days); }));
    const setting = new AutoArchiveSetting({ getAutoArchive: async () => 30, setAutoArchive });
    const first = setting.set(14);
    void setting.set(90);
    void setting.set(null);
    expect(setAutoArchive).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(setAutoArchive.mock.calls.map(([days]) => days)).toEqual([14, null]);
    expect(setting.days).toBeNull();
  });
});
