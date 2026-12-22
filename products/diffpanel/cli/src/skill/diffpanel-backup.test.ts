import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKUP_STEPS } from "@diffpanel/storage/reviews";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createReviewDecisions, hashReviewSnapshot, reviewDecisionsSchema, validateReviewRequest } from "diffpanel";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { renderer } from "../export/fixture.js";
import { registerBackupTool } from "../mcp/backup.js";
import { DaemonClient } from "../mcp/daemon-client.js";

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
    createdAt: z.iso.datetime(),
    reviewId: z.string().min(1),
    revision: z.number().int().positive(),
    scope: z.discriminatedUnion("kind", [reviewScope, reportScope]),
    paths: z.strictObject({ html: z.string().endsWith(".html"), json: z.string().endsWith(".json") }),
  }),
});

const workflowSchema = z.strictObject({
  statusFromEvent: z.strictObject({
    reviewId: z.literal("reviewId"),
    revision: z.literal("revision"),
    exportSequence: z.literal("sequence"),
  }),
  resumeAfterUpload: z.literal("write_summary"),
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
      "Build health",
      "Report link: http://diffpanel.example.test/r/example-monday-2026-01-05/r/build-health",
      "Builds finished: 38 of 40",
      "Median build: 11 min",
      "",
    ].join("\n"));
  });

  it("rejects a receipt that belongs to another report", async () => {
    const { json } = await buildExample("monday", "build-health");
    const source = JSON.parse(json);
    source.receipt = { itemId: "weekly-pulse", decisionAsked: [] };
    await expect(runSummary(JSON.stringify(source))).rejects.toMatchObject({ code: 1, stdout: "" });
  });

  it.each(["reviewId", "revision"] as const)("rejects bundle decisions with a mismatched %s", async (field) => {
    const { json } = await buildExample("monday");
    const source = JSON.parse(json);
    source.decisions[field] = field === "reviewId" ? "other-review" : source.request.revision + 1;
    await expect(runSummary(JSON.stringify(source))).rejects.toMatchObject({ code: 1, stdout: "" });
  });

  it.each([
    [".", "..", "/r/~./r/~.."],
    ["~review", "part / 1", "/r/~~review/r/part%20%2F%201"],
    ["review", "report-\uD800", "/r/review/r/~!%22report-%5Cud800%22"],
    ["review", "a".repeat(8 * 1024), `/r/review#/r/${"a".repeat(8 * 1024)}`],
  ])("links to report IDs with route escaping (case %#)", async (reviewId, itemId, path) => {
    const { json } = await buildExample("vite");
    const source = JSON.parse(json);
    source.request.reviewId = source.decisions.reviewId = reviewId;
    source.request.items[0].id = itemId;
    source.request.items[0].title = "Ops — https://title.example.test/ 👨‍👩‍👧";
    const { stdout } = await runSummary(JSON.stringify(source));
    expect(stdout).toContain(`\nOps — https://title.example.test/ 👨‍👩‍👧\nReport link: ${origin}${path}\n`);
  });

  it("refuses an unsafe report origin without logging credentials or export contents", async () => {
    const { json } = await buildExample("monday");
    await expect(runSummary(json, "https://test-user:test-password@diffpanel.example.test")).rejects.toMatchObject({
      code: 1, stdout: "", stderr: "Could not build a summary from the export JSON and Diffpanel origin.\n",
    });
  });

  it.each(["\u200e", "\u200b", "\u2060", "\u00ad"])("keeps a visible title for invisible text (case %#)", async (invisible) => {
    const { request } = await buildExample("vite");
    request.title = invisible;
    request.items[0]!.title = invisible;
    const decisions = createReviewDecisions(request, await hashReviewSnapshot(request));
    const { json } = (await renderer()).renderExport({ request, decisions, exportedAt: EXPORT_TIME, revisioned: true });
    const { stdout } = await runSummary(json);
    expect(stdout).toMatch(/^Untitled review\n/);
    expect(stdout).toContain(`\nUntitled report\nReport link: ${origin}/r/vite-week-example/r/vite-week\n`);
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

  it.each(["success", "attach_files", "write_summary", "resume"] as const)("follows the Notion handoff on %s", async (outcome) => {
    const { example, workflow } = await readRunbook();
    const { json, html } = await buildExample("monday");
    const summary = (await runSummary(json, example.diffpanelOrigin)).stdout;
    const { reviewId, revision, sequence: exportSequence, paths } = example.event;
    const eventBatch = [example.event, { ...example.event, sequence: exportSequence + 1 }];
    const selected = eventBatch.find((event) => event.sequence === exportSequence)!;
    const statusArgs = Object.fromEntries(
      Object.entries(workflow.statusFromEvent).map(([arg, field]) => [arg, selected[field]]),
    );
    const source = { revision, exportSequence };
    const files = new Map([[paths.html, html], [paths.json, json]]);
    const row = { url: rowUrl, files: outcome === "resume" ? new Map(files) : new Map<string, string>(), body: "" };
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
    const server = new McpServer({ name: "backup-server-test", version: "1.0.0" });
    const client = new Client({ name: "backup-skill-test", version: "1.0.0" });
    const daemon = new DaemonClient({ home: tmpdir() });
    const request = vi.spyOn(daemon, "request").mockImplementation(async (_method, _path, body) => {
      calls.push(body);
      return { reviewId };
    });
    registerBackupTool({ server, client: daemon, onError: vi.fn() }, {
      async run(body) { return { content: [], structuredContent: await body() }; },
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const postStatus = async (step: string, url?: string, note?: string) => {
      const result = await client.callTool({
        name: "backup_status", arguments: { ...statusArgs, step, ...(url && { url }), ...(note && { note }) },
      });
      expect(result.isError).toBeFalsy();
    };

    let url: string | undefined = outcome === "resume" ? row.url : undefined;
    try {
      await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
      const steps = outcome === "resume"
        ? workflow.steps.slice(workflow.steps.findIndex(({ action }) => action === workflow.resumeAfterUpload))
        : workflow.steps;
      for (const action of steps) {
        try {
          if (action.action === "attach_files") {
            url = row.url;
            notion.attach(paths.html);
            notion.attach(paths.json);
          } else if (action.action === "write_summary") {
            notion.write(summary);
          } else {
            await postStatus(action.step, url);
          }
        } catch (error) {
          if (action.action === "report_status") throw error;
          await postStatus(workflow.onFailure.step, url, workflow.onFailure.notes[action.action]);
          break;
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
    for (const [method, path] of request.mock.calls) {
      expect(method).toBe("POST");
      expect(path).toBe(`/api/reviews/${reviewId}/backup-status`);
    }
    const uploaded = { ...source, step: "uploaded", url: rowUrl };
    const expected: unknown[] = outcome === "resume" ? [] : [{ ...source, step: "uploading" }, paths.html, paths.json];
    if (outcome === "attach_files") {
      expected.push({ ...source, step: "failed", note: "Could not attach both export files.", url: rowUrl });
    } else {
      if (outcome !== "resume") expected.push(uploaded);
      expected.push("Write summary", outcome === "write_summary"
        ? { ...source, step: "failed", note: "Could not write the backup summary.", url: rowUrl }
        : { ...source, step: "summary_written", url: rowUrl });
    }
    expect(calls).toEqual(expected);
    expect(row.files).toEqual(outcome === "attach_files" ? new Map([[paths.html, html]]) : files);
    expect(row.body).toBe(outcome === "success" || outcome === "resume" ? summary : "");
  });
});
