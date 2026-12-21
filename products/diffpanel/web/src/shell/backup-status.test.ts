import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import monday from "../../../examples/reports/monday-bundle.json";
import { backupView, safeBackupUrl } from "../export/backup/model";
import { exportFiles } from "../export/model";
import ExportSheet from "../export/sheet/ExportSheet.svelte";
import type { BackupStatus, ExportClient, ExportWritten, LastExport, ReviewClient, ReviewEvent, StoredReview } from "../lib/api";
import { reviewPath } from "../lib/route";
import Shell from "./Shell.svelte";

const bundle = monday as unknown as ReviewRequest;
const ID = bundle.reviewId;
const BACKUP_URL = "https://example.invalid/artifacts/monday-2026-12-14";

function makeReview(backup: BackupStatus | null = null, lastExport: LastExport | null = null, revision = 1): StoredReview {
  const request = revision === bundle.revision ? bundle : { ...bundle, revision };
  return {
    request,
    decisions: createReviewDecisions(request, "0".repeat(64), []),
    progress: [],
    replies: [],
    backup,
    lastExport,
    cursor: 1,
  };
}

function makeClient(cursor?: number): ExportClient {
  const files = exportFiles({ request: bundle, revisioned: true });
  const written: ExportWritten = {
    revision: 1,
    directory: "/data/Diffpanel/exports",
    files,
    paths: { html: `/data/Diffpanel/exports/${files.html}`, json: `/data/Diffpanel/exports/${files.json}` },
    ...(cursor === undefined ? {} : { cursor }),
  };
  return { writeExport: vi.fn(async () => written) };
}

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

describe("Export sheet backup status", () => {
  it("shows idle steps before export and checks off export after saving", async () => {
    render(ExportSheet, { review: makeReview(null), client: makeClient(), onclose: () => {} });
    const section = screen.getByTestId("backup-section");
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Not backed up");
    expect(section.querySelector('[data-step="export"]')?.getAttribute("data-state")).toBe("pending");
    expect(section.querySelector('[data-step="upload"]')?.getAttribute("data-state")).toBe("pending");
    expect(section.querySelector('[data-step="summary"]')?.getAttribute("data-state")).toBe("pending");
    expect(within(section).queryByTestId("backup-link")).toBeNull();
    expect(within(section).queryByTestId("backup-failure")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: /Save to the exports folder/ }));
    await waitFor(() => expect(within(section).getByTestId("backup-badge").textContent).toBe("Waiting for agent"));
    expect(section.querySelector('[data-step="export"]')?.getAttribute("data-state")).toBe("done");
  });

  it("shows uploading, uploaded and summary_written steps with the backup link", () => {
    const uploading: BackupStatus = {
      revision: 1, step: "uploading", note: "Sending HTML and JSON", updatedAt: "2026-12-20T09:22:00.000Z",
    };
    render(ExportSheet, { review: makeReview(uploading), client: makeClient(), onclose: () => {} });
    let section = screen.getByTestId("backup-section");
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Uploading");
    expect(section.querySelector('[data-step="export"]')?.getAttribute("data-state")).toBe("done");
    expect(section.querySelector('[data-step="upload"]')?.getAttribute("data-state")).toBe("running");
    expect(section.querySelector('[data-step="summary"]')?.getAttribute("data-state")).toBe("pending");
    expect(within(section).getByTestId("backup-note").textContent).toBe("Sending HTML and JSON");
    expect(within(section).queryByTestId("backup-link")).toBeNull();
    cleanup();

    const uploaded: BackupStatus = {
      revision: 1, step: "uploaded", url: BACKUP_URL, updatedAt: "2026-12-20T09:23:00.000Z",
    };
    render(ExportSheet, { review: makeReview(uploaded), client: makeClient(), onclose: () => {} });
    section = screen.getByTestId("backup-section");
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Uploaded");
    expect(section.querySelector('[data-step="export"]')?.getAttribute("data-state")).toBe("done");
    expect(section.querySelector('[data-step="upload"]')?.getAttribute("data-state")).toBe("done");
    expect(section.querySelector('[data-step="summary"]')?.getAttribute("data-state")).toBe("running");
    const link = within(section).getByTestId("backup-link") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(BACKUP_URL);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    cleanup();

    const complete: BackupStatus = {
      revision: 1, step: "summary_written", url: BACKUP_URL, updatedAt: "2026-12-20T09:24:00.000Z",
    };
    render(ExportSheet, { review: makeReview(complete), client: makeClient(), onclose: () => {} });
    section = screen.getByTestId("backup-section");
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Summary written");
    expect(section.querySelector('[data-step="export"]')?.getAttribute("data-state")).toBe("done");
    expect(section.querySelector('[data-step="upload"]')?.getAttribute("data-state")).toBe("done");
    expect(section.querySelector('[data-step="summary"]')?.getAttribute("data-state")).toBe("done");
    expect(within(section).getByTestId("backup-link").getAttribute("href")).toBe(BACKUP_URL);
  });

  it("shows a failure with its note, and keeps the link when present", () => {
    const failedUpload: BackupStatus = {
      revision: 1, step: "failed", note: "Database ID was not found.", updatedAt: "2026-12-20T09:25:00.000Z",
    };
    render(ExportSheet, { review: makeReview(failedUpload), client: makeClient(), onclose: () => {} });
    let section = screen.getByTestId("backup-section");
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Failed");
    expect(section.querySelector('[data-step="upload"]')?.getAttribute("data-state")).toBe("failed");
    expect(section.querySelector('[data-step="summary"]')?.getAttribute("data-state")).toBe("pending");
    const alert = within(section).getByRole("alert");
    expect(alert.textContent).toContain("Backup failed");
    expect(alert.textContent).toContain("Database ID was not found.");
    expect(within(section).queryByTestId("backup-link")).toBeNull();
    cleanup();

    const failedSummary: BackupStatus = {
      revision: 1, step: "failed", url: BACKUP_URL, note: "Could not append summary blocks.", updatedAt: "2026-12-20T09:26:00.000Z",
    };
    render(ExportSheet, { review: makeReview(failedSummary), client: makeClient(), onclose: () => {} });
    section = screen.getByTestId("backup-section");
    expect(section.querySelector('[data-step="upload"]')?.getAttribute("data-state")).toBe("done");
    expect(section.querySelector('[data-step="summary"]')?.getAttribute("data-state")).toBe("failed");
    expect(within(section).getByTestId("backup-link").getAttribute("href")).toBe(BACKUP_URL);
    expect(within(section).getByRole("alert").textContent).toContain("Could not append summary blocks.");
  });

  it("ignores unsafe backup URLs when rendering", () => {
    expect(safeBackupUrl("javascript:alert(1)")).toBeNull();
    expect(safeBackupUrl("file:///etc/passwd")).toBeNull();
    expect(safeBackupUrl(BACKUP_URL)).toBe(BACKUP_URL);

    const view = backupView({ revision: 1, step: "uploaded", url: "javascript:alert(1)", updatedAt: "2026-12-20T09:23:00.000Z" });
    expect(view.linkUrl).toBeNull();
  });

  it("updates backup status live inside an open Export sheet when backup_status events arrive", async () => {
    history.replaceState(null, "", reviewPath(ID, { itemId: "build-health" }));
    let current = makeReview(null);
    let emit: ((event: ReviewEvent) => void) | undefined;
    const client: ReviewClient & ExportClient = {
      listReviews: async () => [],
      getReview: async () => current,
      watch: (_id, _cursor, handlers) => {
        emit = handlers.onevent;
        return () => {};
      },
      ...makeClient(),
    };
    render(Shell, { client, now: new Date(2026, 11, 20, 12, 0) });
    await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
    const dialog = await screen.findByRole("dialog", { name: "Export" });
    expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Not backed up");

    current = {
      ...current,
      cursor: 2,
      backup: { revision: 1, step: "uploaded", url: BACKUP_URL, updatedAt: "2026-12-20T09:23:00.000Z" },
    };
    emit!({ kind: "backup_status", itemId: null, step: "uploaded", url: BACKUP_URL, sequence: 2, reviewId: ID, revision: 1, createdAt: "2026-12-20T09:23:00.000Z" });

    await waitFor(() => expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Uploaded"));
    expect(within(dialog).getByTestId("backup-link").getAttribute("href")).toBe(BACKUP_URL);
  });

  it("checks off step 1 when opened after a Submit or CLI export, and resets stale completion when saved again", async () => {
    const lastExport: LastExport = {
      revision: 1,
      scope: { kind: "review" },
      paths: { html: "/data/Diffpanel/exports/monday-r1.html", json: "/data/Diffpanel/exports/monday-r1.json" },
      exportedAt: "2026-12-20T09:21:00.000Z",
      sequence: 3,
    };
    render(ExportSheet, { review: makeReview(null, lastExport), client: makeClient(), onclose: () => {} });
    let section = screen.getByTestId("backup-section");
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Waiting for agent");
    expect(section.querySelector('[data-step="export"]')?.getAttribute("data-state")).toBe("done");
    expect(section.querySelector('[data-step="upload"]')?.getAttribute("data-state")).toBe("pending");
    cleanup();

    // Saving again after a completed backup hides the previous completion until a newer backup_status arrives.
    const completed: BackupStatus = {
      revision: 1, step: "summary_written", url: BACKUP_URL, updatedAt: "2026-12-20T09:24:00.000Z", sequence: 5,
    };
    render(ExportSheet, { review: makeReview(completed, lastExport), client: makeClient(8), onclose: () => {} });
    section = screen.getByTestId("backup-section");
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Summary written");
    expect(within(section).getByTestId("backup-link").getAttribute("href")).toBe(BACKUP_URL);

    await fireEvent.click(screen.getByRole("button", { name: /Save to the exports folder/ }));
    await waitFor(() => expect(within(section).getByTestId("backup-badge").textContent).toBe("Waiting for agent"));
    expect(within(section).queryByTestId("backup-link")).toBeNull();
  });

  it("uses failedStage over link presence when marking which backup step failed", () => {
    const summaryFailedNoUrl = backupView({
      revision: 1, step: "failed", failedStage: "summary", note: "Summary failed", updatedAt: "2026-12-20T09:25:00.000Z",
    });
    expect(summaryFailedNoUrl.steps.map((step) => [step.id, step.state])).toEqual([
      ["export", "done"], ["upload", "done"], ["summary", "failed"],
    ]);

    const uploadFailedWithUrl = backupView({
      revision: 1, step: "failed", failedStage: "upload", url: BACKUP_URL, note: "Upload failed", updatedAt: "2026-12-20T09:26:00.000Z",
    });
    expect(uploadFailedWithUrl.steps.map((step) => [step.id, step.state])).toEqual([
      ["export", "done"], ["upload", "failed"], ["summary", "pending"],
    ]);
  });

  it("keeps keyboard focus inside the dialog when a live uploading retry removes the focused backup link", async () => {
    history.replaceState(null, "", reviewPath(ID, { itemId: "build-health" }));
    let current = makeReview({
      revision: 1, step: "uploaded", url: BACKUP_URL, updatedAt: "2026-12-20T09:23:00.000Z", sequence: 2,
    });
    let emit: ((event: ReviewEvent) => void) | undefined;
    const client: ReviewClient & ExportClient = {
      listReviews: async () => [],
      getReview: async () => current,
      watch: (_id, _cursor, handlers) => {
        emit = handlers.onevent;
        return () => {};
      },
      ...makeClient(),
    };
    render(Shell, { client, now: new Date(2026, 11, 20, 12, 0) });
    await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
    const dialog = await screen.findByRole("dialog", { name: "Export" });
    const link = within(dialog).getByTestId("backup-link") as HTMLAnchorElement;
    link.focus();
    expect(document.activeElement).toBe(link);

    current = {
      ...current,
      cursor: 3,
      backup: { revision: 1, step: "uploading", updatedAt: "2026-12-20T09:24:00.000Z", sequence: 3 },
    };
    emit!({ kind: "backup_status", itemId: null, step: "uploading", sequence: 3, reviewId: ID, revision: 1, createdAt: "2026-12-20T09:24:00.000Z" });

    await waitFor(() => expect(within(dialog).queryByTestId("backup-link")).toBeNull());
    expect(dialog.contains(document.activeElement)).toBe(true);
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Export" })).toBeNull());
  });

  it("refreshes backup status for a sheet pinned to revision 1 after revision 2 arrives", async () => {
    history.replaceState(null, "", reviewPath(ID, { itemId: "build-health" }));
    let rev1 = makeReview({ revision: 1, step: "uploading", updatedAt: "2026-12-20T09:22:00.000Z", sequence: 2 }, null, 1);
    const rev2 = makeReview(null, null, 2);
    let latest = rev1;
    let emit: ((event: ReviewEvent) => void) | undefined;
    const client: ReviewClient & ExportClient = {
      listReviews: async () => [],
      getReview: async (_id, revision) => (revision === 1 ? rev1 : latest),
      watch: (_id, _cursor, handlers) => {
        emit = handlers.onevent;
        return () => {};
      },
      ...makeClient(),
    };
    render(Shell, { client, now: new Date(2026, 11, 20, 12, 0) });
    await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
    const dialog = await screen.findByRole("dialog", { name: "Export" });
    expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Uploading");

    // Revision 2 becomes active while the Export sheet stays pinned to revision 1.
    latest = { ...rev2, cursor: 3 };
    emit!({ kind: "cleared", itemId: "build-health", sequence: 3, reviewId: ID, revision: 2, createdAt: "2026-12-20T09:23:00.000Z" });
    await waitFor(() => expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Uploading"));

    // Revision 1 finishes backing up; the pinned sheet must pick up revision 1's updated status.
    rev1 = makeReview({ revision: 1, step: "summary_written", url: BACKUP_URL, updatedAt: "2026-12-20T09:24:00.000Z", sequence: 4 }, null, 1);
    emit!({ kind: "backup_status", itemId: null, step: "summary_written", url: BACKUP_URL, sequence: 4, reviewId: ID, revision: 1, createdAt: "2026-12-20T09:24:00.000Z" });

    await waitFor(() => expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Summary written"));
    expect(within(dialog).getByTestId("backup-link").getAttribute("href")).toBe(BACKUP_URL);
  });
});
