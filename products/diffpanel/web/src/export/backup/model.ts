import type { BackupStatus } from "../../lib/api";

export type StepVisualState = "pending" | "running" | "done" | "failed";

export interface BackupStepRow {
  id: "export" | "upload" | "summary";
  label: string;
  state: StepVisualState;
}

export interface BackupView {
  badge: { label: string; tone: "neutral" | "info" | "ok" | "danger" };
  steps: BackupStepRow[];
  linkUrl: string | null;
  note: string | null;
  failed: boolean;
}

/** Accepts only http(s) URLs so untrusted backup status payloads cannot inject script or local-file links. */
export function safeBackupUrl(url?: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Projects the latest backup status event and local export state onto the Export sheet's backup step list. */
export function backupView(backup: BackupStatus | null | undefined, exported = false): BackupView {
  const linkUrl = safeBackupUrl(backup?.url);
  const note = backup?.note?.trim() ? backup.note.trim() : null;
  switch (backup?.step) {
    case "uploading":
      return {
        badge: { label: "Uploading", tone: "info" },
        steps: [
          { id: "export", label: "Export HTML and JSON", state: "done" },
          { id: "upload", label: "Upload files", state: "running" },
          { id: "summary", label: "Write summary", state: "pending" },
        ],
        linkUrl,
        note,
        failed: false,
      };
    case "uploaded":
      return {
        badge: { label: "Uploaded", tone: "info" },
        steps: [
          { id: "export", label: "Export HTML and JSON", state: "done" },
          { id: "upload", label: "Upload files", state: "done" },
          { id: "summary", label: "Write summary", state: "running" },
        ],
        linkUrl,
        note,
        failed: false,
      };
    case "summary_written":
      return {
        badge: { label: "Summary written", tone: "ok" },
        steps: [
          { id: "export", label: "Export HTML and JSON", state: "done" },
          { id: "upload", label: "Upload files", state: "done" },
          { id: "summary", label: "Write summary", state: "done" },
        ],
        linkUrl,
        note,
        failed: false,
      };
    case "failed":
      return {
        badge: { label: "Failed", tone: "danger" },
        steps: [
          { id: "export", label: "Export HTML and JSON", state: "done" },
          { id: "upload", label: "Upload files", state: linkUrl ? "done" : "failed" },
          { id: "summary", label: "Write summary", state: linkUrl ? "failed" : "pending" },
        ],
        linkUrl,
        note,
        failed: true,
      };
    default:
      return {
        badge: { label: exported ? "Waiting for agent" : "Not backed up", tone: "neutral" },
        steps: [
          { id: "export", label: "Export HTML and JSON", state: exported ? "done" : "pending" },
          { id: "upload", label: "Upload files", state: "pending" },
          { id: "summary", label: "Write summary", state: "pending" },
        ],
        linkUrl: null,
        note: null,
        failed: false,
      };
  }
}
