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

function makeReview(
  backup: BackupStatus | null = null,
  lastExport: LastExport | null = null,
  revision = 1,
  exports?: LastExport[],
): StoredReview {
  const request = revision === bundle.revision ? bundle : { ...bundle, revision };
  return {
    request,
    decisions: createReviewDecisions(request, "0".repeat(64), []),
    progress: [],
    replies: [],
    backup,
    lastExport,
    ...(exports === undefined ? {} : { exports }),
    cursor: 1,
  };
}

function makeClient(): ExportClient {
  const files = exportFiles({ request: bundle, revisioned: true });
  const written: ExportWritten = {
    revision: 1,
    directory: "/data/Diffpanel/exports",
    files,
    paths: { html: `/data/Diffpanel/exports/${files.html}`, json: `/data/Diffpanel/exports/${files.json}` },
  };
  return { writeExport: vi.fn(async () => written) };
}

async function openLiveExportSheet(getReview: (id: string, revision?: number) => Promise<StoredReview | null>) {
  history.replaceState(null, "", reviewPath(ID, { itemId: "build-health" }));
  let emit: ((event: ReviewEvent) => void) | undefined;
  const client: ReviewClient & ExportClient = {
    listReviews: async () => [],
    getReview,
    watch: (_id, _cursor, handlers) => {
      emit = handlers.onevent;
      return () => {};
    },
    ...makeClient(),
  };
  render(Shell, { client, now: new Date(2026, 11, 20, 12, 0) });
  await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
  const dialog = await screen.findByRole("dialog", { name: "Export" });
  return { dialog, emit: (event: ReviewEvent) => emit!(event) };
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
    let current = makeReview(null);
    const { dialog, emit } = await openLiveExportSheet(async () => current);
    expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Not backed up");

    current = {
      ...current,
      cursor: 2,
      backup: { revision: 1, step: "uploaded", url: BACKUP_URL, updatedAt: "2026-12-20T09:23:00.000Z", sequence: 2 },
    };
    emit({ kind: "backup_status", itemId: null, step: "uploaded", url: BACKUP_URL, sequence: 2, reviewId: ID, revision: 1, createdAt: "2026-12-20T09:23:00.000Z" });

    await waitFor(() => expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Uploaded"));
    expect(within(dialog).getByTestId("backup-link").getAttribute("href")).toBe(BACKUP_URL);
  });

  it("matches persisted export and backup status to the selected scope and exportSequence", async () => {
    const reportExport: LastExport = {
      revision: 1,
      scope: { kind: "report", itemId: "build-health" },
      paths: { html: "/data/Diffpanel/exports/monday-r1-build-health.html", json: "/data/Diffpanel/exports/monday-r1-build-health.json" },
      exportedAt: "2026-12-20T09:21:00.000Z",
      sequence: 3,
    };
    render(ExportSheet, {
      review: makeReview(null, reportExport, 1, [reportExport]),
      client: makeClient(),
      reportId: "build-health",
      initial: "report",
      onclose: () => {},
    });
    let section = screen.getByTestId("backup-section");
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Waiting for agent");
    expect(section.querySelector('[data-step="export"]')?.getAttribute("data-state")).toBe("done");

    // Switching to Whole review must not show the single-report export as done.
    await fireEvent.click(screen.getByRole("button", { name: /Whole review/ }));
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Not backed up");
    expect(section.querySelector('[data-step="export"]')?.getAttribute("data-state")).toBe("pending");
    cleanup();

    // A late summary_written for export A (exportSequence 3) must not mark newer export B (sequence 7) complete.
    const exportB: LastExport = {
      revision: 1,
      scope: { kind: "review" },
      paths: { html: "/data/Diffpanel/exports/monday-r1.html", json: "/data/Diffpanel/exports/monday-r1.json" },
      exportedAt: "2026-12-20T09:25:00.000Z",
      sequence: 7,
    };
    const lateA: BackupStatus = {
      revision: 1, step: "summary_written", url: BACKUP_URL, exportSequence: 3, updatedAt: "2026-12-20T09:26:00.000Z", sequence: 8,
    };
    render(ExportSheet, { review: makeReview(lateA, exportB, 1, [exportB]), client: makeClient(), onclose: () => {} });
    section = screen.getByTestId("backup-section");
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Waiting for agent");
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
    let current = makeReview({
      revision: 1, step: "uploaded", url: BACKUP_URL, updatedAt: "2026-12-20T09:23:00.000Z", sequence: 2,
    });
    const { dialog, emit } = await openLiveExportSheet(async () => current);
    const link = within(dialog).getByTestId("backup-link") as HTMLAnchorElement;
    link.focus();
    expect(document.activeElement).toBe(link);

    current = {
      ...current,
      cursor: 3,
      backup: { revision: 1, step: "uploading", updatedAt: "2026-12-20T09:24:00.000Z", sequence: 3 },
    };
    emit({ kind: "backup_status", itemId: null, step: "uploading", sequence: 3, reviewId: ID, revision: 1, createdAt: "2026-12-20T09:24:00.000Z" });

    await waitFor(() => expect(within(dialog).queryByTestId("backup-link")).toBeNull());
    expect(dialog.contains(document.activeElement)).toBe(true);
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Export" })).toBeNull());
  });

  it("preserves and refreshes pinned revision 1 backup status after revision 2 arrives", async () => {
    let rev1 = { ...makeReview({ revision: 1, step: "uploading", updatedAt: "2026-12-20T09:22:00.000Z", sequence: 2 }, null, 1), cursor: 2 };
    const rev2 = { ...makeReview(null, null, 2), cursor: 5 };
    let latest = rev1;
    const { dialog, emit } = await openLiveExportSheet(async (_id, revision) => (revision === 1 ? rev1 : latest));
    expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Uploading");

    // Revision 1 reaches Summary written while active.
    rev1 = { ...makeReview({ revision: 1, step: "summary_written", url: BACKUP_URL, updatedAt: "2026-12-20T09:23:00.000Z", sequence: 4 }, null, 1), cursor: 4 };
    latest = rev1;
    emit({ kind: "backup_status", itemId: null, step: "summary_written", url: BACKUP_URL, sequence: 4, reviewId: ID, revision: 1, createdAt: "2026-12-20T09:23:00.000Z" });
    await waitFor(() => expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Summary written"));

    // Revision 2 arrives; the sheet pinned to revision 1 must NOT revert to Uploading.
    latest = rev2;
    emit({ kind: "cleared", itemId: "build-health", sequence: 5, reviewId: ID, revision: 2, createdAt: "2026-12-20T09:24:00.000Z" });
    await waitFor(() => expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Summary written"));

    // Later revision 1 status update still refreshes the pinned sheet.
    rev1 = { ...makeReview({ revision: 1, step: "failed", failedStage: "summary", note: "Retry failed", updatedAt: "2026-12-20T09:25:00.000Z", sequence: 6 }, null, 1), cursor: 6 };
    emit({ kind: "backup_status", itemId: null, step: "failed", note: "Retry failed", sequence: 6, reviewId: ID, revision: 1, createdAt: "2026-12-20T09:25:00.000Z" });
    await waitFor(() => expect(within(dialog).getByTestId("backup-badge").textContent).toBe("Failed"));
  });

  it("keeps a live status that arrives before Save resolves, and does not mark both scopes complete on an untagged update", async () => {
    const reviewExport: LastExport = {
      revision: 1, scope: { kind: "review" },
      paths: { html: "/data/Diffpanel/exports/monday-r1.html", json: "/data/Diffpanel/exports/monday-r1.json" },
      exportedAt: "2026-12-20T09:21:00.000Z", sequence: 2,
    };
    const reportExport: LastExport = {
      revision: 1, scope: { kind: "report", itemId: "build-health" },
      paths: { html: "/data/Diffpanel/exports/monday-r1-build-health.html", json: "/data/Diffpanel/exports/monday-r1-build-health.json" },
      exportedAt: "2026-12-20T09:22:00.000Z", sequence: 4,
    };
    const untaggedDone: BackupStatus = {
      revision: 1, step: "summary_written", url: BACKUP_URL, updatedAt: "2026-12-20T09:23:00.000Z", sequence: 5,
    };
    render(ExportSheet, {
      review: makeReview(untaggedDone, reportExport, 1, [reviewExport, reportExport]),
      client: makeClient(),
      reportId: "build-health",
      initial: "review",
      onclose: () => {},
    });
    const section = screen.getByTestId("backup-section");
    // Whole review (seq 2) is not the latest export (seq 4), so an untagged summary_written does not mark it complete.
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Waiting for agent");
    await fireEvent.click(screen.getByRole("button", { name: /This report/ }));
    expect(within(section).getByTestId("backup-badge").textContent).toBe("Summary written");
    cleanup();

    // Live SSE status arriving while Save is still in flight must remain visible after Save resolves.
    const files = exportFiles({ request: bundle, revisioned: true });
    let resolveWrite!: (value: ExportWritten) => void;
    const pendingWrite = new Promise<ExportWritten>((resolve) => { resolveWrite = resolve; });
    const delayedClient: ExportClient = { writeExport: () => pendingWrite };
    const { rerender } = render(ExportSheet, { review: makeReview(null), client: delayedClient, onclose: () => {} });
    await fireEvent.click(screen.getByRole("button", { name: /Save to the exports folder/ }));
    const freshStatus: BackupStatus = {
      revision: 1, step: "summary_written", url: BACKUP_URL, updatedAt: "2026-12-20T09:25:00.000Z", sequence: 6,
    };
    await rerender({ review: makeReview(freshStatus), client: delayedClient, backup: freshStatus, onclose: () => {} });
    resolveWrite({
      revision: 1, directory: "/data/Diffpanel/exports", files,
      paths: { html: `/data/Diffpanel/exports/${files.html}`, json: `/data/Diffpanel/exports/${files.json}` },
    });
    await waitFor(() => expect(screen.getByTestId("written")).toBeTruthy());
    expect(within(screen.getByTestId("backup-section")).getByTestId("backup-badge").textContent).toBe("Summary written");
    cleanup();

    // Cloned pre-save backup object reloaded while Save is in flight stays hidden as Waiting for agent.
    let resolveResave!: (value: ExportWritten) => void;
    const resavePending = new Promise<ExportWritten>((resolve) => { resolveResave = resolve; });
    const resaveClient: ExportClient = { writeExport: () => resavePending };
    const priorDone: BackupStatus = {
      revision: 1, step: "summary_written", url: BACKUP_URL, updatedAt: "2026-12-20T09:24:00.000Z", sequence: 5,
    };
    const priorExport: LastExport = { ...reviewExport, sequence: 2, backup: priorDone };
    const resaveView = render(ExportSheet, {
      review: makeReview(priorDone, priorExport, 1, [priorExport]), client: resaveClient, onclose: () => {},
    });
    await fireEvent.click(screen.getByRole("button", { name: /Save to the exports folder/ }));
    const clonedPrior: BackupStatus = { ...priorDone };
    const clonedExport: LastExport = { ...priorExport, backup: clonedPrior };
    await resaveView.rerender({
      review: makeReview(clonedPrior, clonedExport, 1, [clonedExport]),
      client: resaveClient, backup: clonedPrior, lastExport: clonedExport, exports: [clonedExport], onclose: () => {},
    });
    resolveResave({
      revision: 1, directory: "/data/Diffpanel/exports", files,
      paths: { html: `/data/Diffpanel/exports/${files.html}`, json: `/data/Diffpanel/exports/${files.json}` },
    });
    await waitFor(() => expect(screen.getByTestId("written")).toBeTruthy());
    expect(within(screen.getByTestId("backup-section")).getByTestId("backup-badge").textContent).toBe("Waiting for agent");
    cleanup();

    // A newer untagged retry supersedes an older tagged summary_written on a single export.
    const untaggedRetryFailed: BackupStatus = {
      revision: 1, step: "failed", failedStage: "upload", note: "Retry failed", updatedAt: "2026-12-20T09:27:00.000Z", sequence: 8,
    };
    render(ExportSheet, {
      review: makeReview(untaggedRetryFailed, priorExport, 1, [priorExport]), client: makeClient(), onclose: () => {},
    });
    expect(within(screen.getByTestId("backup-section")).getByTestId("backup-badge").textContent).toBe("Failed");
  });
});
