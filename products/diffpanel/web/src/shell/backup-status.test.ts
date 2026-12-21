import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import monday from "../../../examples/reports/monday-bundle.json";
import { backupView, safeBackupUrl } from "../export/backup/model";
import { exportFiles } from "../export/model";
import ExportSheet from "../export/sheet/ExportSheet.svelte";
import type { BackupStatus, ExportClient, ExportWritten, ReviewClient, ReviewEvent, StoredReview } from "../lib/api";
import { reviewPath } from "../lib/route";
import Shell from "./Shell.svelte";

const bundle = monday as unknown as ReviewRequest;
const ID = bundle.reviewId;
const BACKUP_URL = "https://example.invalid/artifacts/monday-2026-12-14";

function makeReview(backup: BackupStatus | null = null): StoredReview {
  return {
    request: bundle,
    decisions: createReviewDecisions(bundle, "0".repeat(64), []),
    progress: [],
    replies: [],
    backup,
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
});
