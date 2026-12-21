import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKUP_STEPS } from "@diffpanel/storage/reviews";
import { createReviewDecisions, hashReviewSnapshot, reviewDecisionsSchema, validateReviewRequest } from "diffpanel";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { renderer } from "../export/fixture.js";

const exec = promisify(execFile);
const skillRoot = new URL("../../../skills/diffpanel-backup/", import.meta.url);
const examples = new URL("../../../examples/reports/", import.meta.url);
const script = fileURLToPath(new URL("scripts/build-summary.mjs", skillRoot));
const EXPORT_TIME = "2026-12-20T09:21:00.000Z";
const origin = "http://diffpanel.example.test";
const rowUrl = "https://notion.example.test/backup";

async function readJson(path: URL): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function buildExample(name: "monday" | "vite", reportId?: string) {
  const filename = name === "monday" ? "monday-bundle.json" : "vite-week.json";
  const checked = validateReviewRequest(await readJson(new URL(filename, examples)));
  if (!checked.valid) throw new Error("Invalid example review request");
  const { request } = checked;
  const decisions = name === "monday"
    ? reviewDecisionsSchema.parse(await readJson(new URL("monday-decisions.json", examples)))
    : createReviewDecisions(request, await hashReviewSnapshot(request));
  const rendered = (await renderer()).renderExport({
    request, decisions, exportedAt: EXPORT_TIME, revisioned: true, ...(reportId === undefined ? {} : { reportId }),
  });
  return { ...rendered, request };
}

async function runSummary(json: string, diffpanelOrigin = origin) {
  const dir = await mkdtemp(join(tmpdir(), "diffpanel-backup-"));
  try {
    const path = join(dir, "export.json");
    await writeFile(path, json);
    return await exec(process.execPath, [script, path, diffpanelOrigin], { timeout: 5_000 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const reviewScope = z.strictObject({ kind: z.literal("review") });
const reportScope = z.strictObject({ kind: z.literal("report"), itemId: z.string().min(1) });
const configSchema = z.strictObject({
  notion: z.strictObject({ dataSourceId: z.uuid(), filesProperty: z.string().min(1) }),
  diffpanelOrigin: z.url({ protocol: /^https?$/ }),
  event: z.strictObject({
    kind: z.literal("export_ready"),
    sequence: z.number().int().positive(),
    reviewId: z.string().min(1),
    revision: z.number().int().positive(),
    scope: z.discriminatedUnion("kind", [reviewScope, reportScope]),
    paths: z.strictObject({ html: z.string().endsWith(".html"), json: z.string().endsWith(".json") }),
  }),
});

const workflowSchema = z.strictObject({
  steps: z.array(z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("attach_files") }),
    z.strictObject({ action: z.literal("write_summary") }),
    z.strictObject({ action: z.literal("report_status"), step: z.enum(BACKUP_STEPS) }),
  ])),
  onFailure: z.strictObject({
    action: z.literal("report_status"),
    step: z.literal("failed"),
    notes: z.strictObject({ prepare: z.string().min(1), attach_files: z.string().min(1), write_summary: z.string().min(1) }),
  }),
});

async function readRunbook() {
  return {
    example: configSchema.parse(await readJson(new URL("references/example-input.json", skillRoot))),
    workflow: workflowSchema.parse(await readJson(new URL("references/workflow.json", skillRoot))),
  };
}

describe("diffpanel-backup skill", () => {
  it.each(["vite", "monday"] as const)("builds the checked-in summary from the %s export", async (name) => {
    const { json } = await buildExample(name);
    const expected = await readFile(new URL(`fixtures/backup-${name}.txt`, import.meta.url), "utf8");
    expect(await runSummary(json)).toEqual({ stdout: expected, stderr: "" });
  });

  it("summarizes only the exported report and its decision data", async () => {
    const { json } = await buildExample("monday", "build-health");
    expect((await runSummary(json)).stdout).toBe([
      "Build health",
      "Run date: 2026-01-05",
      "Decisions: 1 recorded, 0 open. Report-line asks: 0.",
      "",
      "Build health — http://diffpanel.example.test/r/example-monday-2026-01-05/r/build-health",
      "Builds finished: 38 of 40",
      "Median build: 11 min",
      "",
    ].join("\n"));
  });

  it("refuses an unsafe report origin without logging credentials or export contents", async () => {
    const { json } = await buildExample("monday");
    await expect(runSummary(json, "https://test-user:test-password@diffpanel.example.test")).rejects.toMatchObject({
      code: 1, stdout: "", stderr: "Could not build a summary from the export JSON and Diffpanel origin.\n",
    });
  });

  it("documents the live MCP contract and ships valid input for the Monday example", async () => {
    const skillText = await readFile(new URL("SKILL.md", skillRoot), "utf8");
    for (const term of ["export_ready", "backup_status", ...BACKUP_STEPS]) expect(skillText).toContain(`\`${term}\``);
    const { example, workflow } = await readRunbook();
    const { request, files, json } = await buildExample("monday");
    expect(example.event).toMatchObject({
      reviewId: request.reviewId, revision: request.revision, scope: { kind: "review" },
      paths: { html: `/example/exports/${files.html}`, json: `/example/exports/${files.json}` },
    });
    expect(workflow.steps.flatMap((step) => step.action === "report_status" ? [step.step] : [])).toEqual(BACKUP_STEPS.slice(0, -1));
    await expect(runSummary(json, example.diffpanelOrigin)).resolves.toMatchObject({ stderr: "" });
  });

  it.each(["success", "attach_files", "write_summary"] as const)("follows the Notion handoff on %s", async (outcome) => {
    const { example, workflow } = await readRunbook();
    const { json, html } = await buildExample("monday");
    const summary = (await runSummary(json, example.diffpanelOrigin)).stdout;
    const { reviewId, revision, sequence: exportSequence, paths } = example.event;
    const source = { reviewId, revision, exportSequence };
    const files = new Map([[paths.html, html], [paths.json, json]]);
    const row = { url: rowUrl, files: new Map<string, string>(), body: "" };
    const calls: unknown[] = [];
    const notion = {
      attach(path: string) {
        calls.push(path);
        if (outcome === "attach_files" && path === paths.json) throw new Error("Fake upload failure");
        row.files.set(path, files.get(path)!);
      },
      write(body: string) {
        calls.push("Write summary");
        if (outcome === "write_summary") throw new Error("Fake append failure");
        row.body = body;
      },
    };
    let url: string | undefined;
    for (const action of workflow.steps) {
      try {
        if (action.action === "attach_files") {
          url = row.url;
          notion.attach(paths.html);
          notion.attach(paths.json);
        } else if (action.action === "write_summary") {
          notion.write(summary);
        } else {
          calls.push({ ...source, step: action.step, ...(url && { url }) });
        }
      } catch (error) {
        if (action.action === "report_status") throw error;
        calls.push({ ...source, step: workflow.onFailure.step, note: workflow.onFailure.notes[action.action], url });
        break;
      }
    }
    const uploaded = { ...source, step: "uploaded", url: rowUrl };
    const expected: unknown[] = [{ ...source, step: "uploading" }, paths.html, paths.json];
    if (outcome === "attach_files") {
      expected.push({ ...source, step: "failed", note: "Could not attach both export files.", url: rowUrl });
    } else {
      expected.push(uploaded, "Write summary", outcome === "write_summary"
        ? { ...source, step: "failed", note: "Could not write the backup summary.", url: rowUrl }
        : { ...source, step: "summary_written", url: rowUrl });
    }
    expect(calls).toEqual(expected);
    expect(row.files).toEqual(outcome === "attach_files" ? new Map([[paths.html, html]]) : files);
    expect(row.body).toBe(outcome === "success" ? summary : "");
  });
});
