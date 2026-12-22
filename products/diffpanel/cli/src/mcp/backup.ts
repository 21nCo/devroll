/// <reference lib="es2024.string" />
import {
  BACKUP_STEPS, type BackupStep, type ReviewBackupStatus, type ReviewLastExport,
} from "@diffpanel/storage/reviews";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { httpUrl } from "diffpanel";
import { z } from "zod";
import { apiReviewId } from "./daemon-client.js";
import { DiffpanelToolError } from "./errors.js";
import type { ToolContext } from "./tools.js";

export { BACKUP_STEPS, type BackupStep, type ReviewBackupStatus, type ReviewLastExport };

export interface BackupDeps {
  readonly run: (body: () => Promise<Record<string, unknown>>) => Promise<CallToolResult>;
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
      exportSequence: z.number().int().min(1).optional().describe("Sequence number of the originating export_ready event, when known."),
    },
  }, ({ reviewId, revision, step, note, url, exportSequence }) => deps.run(async () => {
    const segment = apiReviewId(reviewId);
    if (note !== undefined && !note.isWellFormed()) {
      throw new DiffpanelToolError("invalid_request", "note must be well-formed Unicode text.");
    }
    if (url !== undefined) {
      if (!url.isWellFormed()) throw new DiffpanelToolError("invalid_request", "url must be well-formed Unicode text.");
      const parsed = httpUrl.safeParse(url);
      if (!parsed.success) {
        throw new DiffpanelToolError("invalid_request", parsed.error.issues[0]?.message ?? "url must be a valid http or https URL.");
      }
    }
    try {
      const status = await client.request("POST", `/api/reviews/${segment}/backup-status`, {
        revision,
        step,
        ...(note === undefined ? {} : { note }),
        ...(url === undefined ? {} : { url }),
        ...(exportSequence === undefined ? {} : { exportSequence }),
      }) as ReviewBackupStatus & { reviewId: string };
      return { ...status };
    } catch (error) {
      if (error instanceof DiffpanelToolError && error.code === "invalid_input") {
        throw new DiffpanelToolError("invalid_request", error.message, {}, { cause: error });
      }
      throw error;
    }
  }));
}
