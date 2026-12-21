/// <reference lib="es2024.string" />
import { BACKUP_STEPS, type BackupStep, type ReviewBackupStatus } from "@diffpanel/storage/reviews";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { apiReviewId } from "./daemon-client.js";
import { DiffpanelToolError } from "./errors.js";
import type { ToolContext } from "./tools.js";

export { BACKUP_STEPS, type BackupStep, type ReviewBackupStatus };

export interface BackupDeps {
  readonly run: (body: () => Promise<Record<string, unknown>>) => Promise<CallToolResult>;
}

function validateUrl(url: string): string {
  if (!url.isWellFormed()) throw new DiffpanelToolError("invalid_request", "url must be well-formed Unicode text.");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DiffpanelToolError("invalid_request", "url must be a valid http or https URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new DiffpanelToolError("invalid_request", "url must use http or https.");
  }
  return url;
}

export function registerBackupTool(context: ToolContext, deps: BackupDeps): void {
  const { server, client } = context;
  server.registerTool("backup_status", {
    title: "Report backup status",
    description:
      "Records a backup step for a review revision so the Export sheet shows where the backup is. " +
      "Steps are uploading, uploaded, summary_written and failed; pass url once the backup destination exists and note for extra context or a failure reason. " +
      "Diffpanel never uploads anything itself, and backup status events never wake wait_for_decisions.",
    inputSchema: {
      reviewId: z.string().min(1).describe("The review's reviewId."),
      revision: z.number().int().min(1).describe("The review revision being backed up."),
      step: z.enum(BACKUP_STEPS).describe("The backup step: uploading, uploaded, summary_written or failed."),
      note: z.string().optional().describe("A short note or failure reason shown in the Export sheet."),
      url: z.string().optional().describe("The http(s) URL of the backup destination once created."),
    },
  }, ({ reviewId, revision, step, note, url }) => deps.run(async () => {
    const segment = apiReviewId(reviewId);
    if (note !== undefined && !note.isWellFormed()) {
      throw new DiffpanelToolError("invalid_request", "note must be well-formed Unicode text.");
    }
    const validatedUrl = url === undefined ? undefined : validateUrl(url);
    const status = await client.request("POST", `/api/reviews/${segment}/backup-status`, {
      revision,
      step,
      ...(note === undefined ? {} : { note }),
      ...(validatedUrl === undefined ? {} : { url: validatedUrl }),
    }) as ReviewBackupStatus & { reviewId: string };
    return { ...status };
  }));
}
