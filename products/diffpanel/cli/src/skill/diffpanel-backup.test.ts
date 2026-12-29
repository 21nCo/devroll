import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AssetStore } from "@diffpanel/storage";
import { BACKUP_STEPS, ReviewStore, type ReviewEvent } from "@diffpanel/storage/reviews";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createReviewDecisions, hashReviewSnapshot, isDecisionItem, reviewDecisionsSchema, validateReviewRequest } from "diffpanel";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { exportAndNotify } from "../export/backup.js";
import { mondayBundle, oversizedRenderer, renderer } from "../export/fixture.js";
import { librarySource } from "../export/screenshots.js";
import { registerBackupTool } from "../mcp/backup.js";
import { DaemonClient } from "../mcp/daemon-client.js";
import { TINY_PNGS } from "../testing/tiny-pngs.js";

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

type ExportReadyEvent = Extract<ReviewEvent, { kind: "export_ready" }>;
type HandoffEvent = Pick<ExportReadyEvent, "reviewId" | "revision" | "sequence" | "paths">;
type HandoffOutcome = "success" | "attach_files" | "write_summary" | "resume";
type Runbook = Awaited<ReturnType<typeof readRunbook>>;

interface PreparedBackup {
  paths: HandoffEvent["paths"];
  files: ReadonlyMap<string, string | Buffer>;
  summary: string;
  footerTime?: string;
}

// Exercise the runbook with a private copy, using only the archive's page for verification.
async function stageBackup(event: ExportReadyEvent, staging: string, runbook: Runbook): Promise<PreparedBackup> {
  const pagePath = join(staging, basename(event.paths.html));
  const jsonPath = join(staging, basename(event.paths.json));
  await Promise.all([copyFile(event.paths.html, pagePath), copyFile(event.paths.json, jsonPath)]);
  const jsonBytes = await readFile(jsonPath);
  const source = JSON.parse(jsonBytes.toString("utf8"));
  const archive = pagePath.endsWith(".zip");
  const pageBytes = await readFile(pagePath);
  const pageEntry = archive ? unzipSync(pageBytes, { filter: ({ name }) => name === "review.html" })["review.html"] : pageBytes;
  const footerTime = pageEntry && strFromU8(pageEntry).match(/<p class="[^"]*\bfoot\b[^"]*">Exported <time datetime="([^"]+)">/)?.[1];
  const review = event.scope.kind === "report" ? source.review : source.request;
  if (source.schema !== "diffpanel.export/1" || review?.reviewId !== event.reviewId || review.revision !== event.revision ||
      source.scope?.kind !== event.scope.kind || (event.scope.kind === "report" && source.scope.itemId !== event.scope.itemId) ||
      !footerTime || footerTime !== source.exportedAt || footerTime > event.createdAt) {
    throw new Error(runbook.workflow.onFailure.notes.prepare);
  }

  const countArg = event.screenshots === undefined ? [] : ["--screenshots", String(event.screenshots)];
  const { stdout } = await exec(process.execPath, [script, jsonPath, runbook.example.diffpanelOrigin, ...countArg], { timeout: 5_000 });
  return {
    paths: { html: pagePath, json: jsonPath },
    files: new Map([[pagePath, pageBytes], [jsonPath, jsonBytes]]),
    summary: stdout,
    footerTime,
  };
}

async function runNotionHandoff<Event extends HandoffEvent>(
  event: Event,
  eventBatch: readonly Event[],
  workflow: Runbook["workflow"],
  prepare: (selected: Event) => Promise<PreparedBackup>,
  { outcome = "success", onAttach, calls = [] }: {
    outcome?: HandoffOutcome;
    onAttach?: (path: string) => void;
    calls?: unknown[];
  } = {},
) {
  const selected = eventBatch.find((entry) => entry.sequence === event.sequence);
  if (!selected) throw new Error("Expected a saved export event");
  const { reviewId } = selected;
  const statusArgs = Object.fromEntries(
    Object.entries(workflow.statusFromEvent).map(([arg, field]) => [arg, selected[field]]),
  );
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

  try {
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const { paths, files, summary, footerTime } = await prepare(selected).catch(async (error: unknown) => {
      await postStatus(workflow.onFailure.step, undefined, workflow.onFailure.notes.prepare);
      throw error;
    });
    const row = { url: rowUrl, files: new Map<string, string | Buffer>(outcome === "resume" ? files : []), body: "" };
    const notion = {
      attach(path: string) {
        calls.push(path);
        if (outcome === "attach_files" && path === paths.json) throw new Error("Fake upload failure");
        row.files.set(path, files.get(path)!);
        onAttach?.(path);
      },
      write(body: string) {
        calls.push("Write summary");
        if (outcome === "write_summary") throw new Error("Fake append failure");
        row.body = body;
      },
    };
    let url: string | undefined = outcome === "resume" ? row.url : undefined;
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
    return { calls, row, footerTime };
  } finally {
    await client.close();
    await server.close();
    for (const [method, path] of request.mock.calls) {
      expect(method).toBe("POST");
      expect(path).toBe(`/api/reviews/${reviewId}/backup-status`);
    }
  }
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
    const { revision, sequence: exportSequence, paths } = example.event;
    const eventBatch = [example.event, { ...example.event, sequence: exportSequence + 1 }];
    const source = { revision, exportSequence };
    const files = new Map([[paths.html, html], [paths.json, json]]);
    const { calls, row } = await runNotionHandoff(
      example.event, eventBatch, workflow, async (event) => ({ paths: event.paths, files, summary }), { outcome },
    );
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

  it("describes both attachment forms at the skill entry point", async () => {
    const skillText = await readFile(new URL("SKILL.md", skillRoot), "utf8");
    expect(skillText).toContain("standalone HTML file or a ZIP");
    expect(skillText).toContain("inspect only `review.html` inside the staged archive and attach the intact ZIP with its source JSON");
  });

  it("stages and backs up the selected saved event, including ZIP, zero and legacy counts", { timeout: 20_000 }, async () => {
    const runbook = await readRunbook();
    const home = await mkdtemp(join(tmpdir(), "diffpanel-backup-archive-"));
    try {
      const request = await mondayBundle();
      const assets = await AssetStore.open(home);
      const refs: string[] = [];
      try {
        for (const png of TINY_PNGS.slice(0, 2)) refs.push((await assets.addBytes(png)).asset.ref);
      } finally {
        assets.close();
      }
      const shot = { id: "one", label: "One", viewport: { width: 1440, height: 900 }, theme: "light" as const, before: refs[0]!, after: refs[1]! };
      request.items.find(isDecisionItem)!.evidence = [{
        type: "screenshots", id: "shots", title: "Before and after", for: { items: ["hunk-1"] },
        shots: [shot, { ...shot, id: "repeated", label: "Same source images again" }],
      }];

      const store = await ReviewStore.open(home);
      try {
        vi.useFakeTimers({ toFake: ["Date"], now: new Date(EXPORT_TIME) });
        await store.publish(request);
        const directory = join(home, "exports");
        const now = () => new Date();
        const zip = await exportAndNotify(store, {
          directory, now, screenshots: () => librarySource(home),
          renderer: oversizedRenderer,
        }, { reviewId: request.reviewId });
        expect(zip).toMatchObject({ form: "bundle", screenshots: 2 });
        expect((await readFile(zip!.paths.html)).includes("assets/changes-1.png")).toBe(true);
        expect((await store.getReview(request.reviewId))?.lastExport).toMatchObject({ sequence: zip!.cursor, screenshots: 2 });

        const laterTime = "2026-12-20T09:21:01.000Z";
        vi.setSystemTime(new Date(laterTime));
        const later = await exportAndNotify(store, { directory, now, renderer }, { reviewId: request.reviewId });
        expect(later).toMatchObject({ form: "file", screenshots: 0 });
        expect((await store.getReview(request.reviewId))?.lastExport).toMatchObject({ sequence: later!.cursor, screenshots: 0 });
        const legacySequence = await store.recordExportReady(request.reviewId, later!.revision, { kind: "review" }, later!.paths);
        expect((await store.getReview(request.reviewId))?.lastExport).not.toHaveProperty("screenshots");

        const events = (await store.listEvents(request.reviewId)).filter((entry) => entry.kind === "export_ready");
        const select = (sequence: number | undefined): ExportReadyEvent => {
          const event = events.find((entry) => entry.sequence === sequence);
          if (!event) throw new Error("Expected a saved export event");
          return event;
        };
        const zipEvent = select(zip!.cursor);
        const zeroEvent = select(later!.cursor);
        const legacyEvent = select(legacySequence);
        expect(zipEvent).toMatchObject({ paths: zip!.paths, screenshots: zip!.screenshots });
        expect(zeroEvent).toMatchObject({ paths: later!.paths, screenshots: later!.screenshots });
        expect(legacyEvent).not.toHaveProperty("screenshots");
        expect([zipEvent.createdAt, zeroEvent.createdAt, legacyEvent.createdAt]).toEqual([EXPORT_TIME, laterTime, laterTime]);

        const attach = vi.fn<(path: string) => void>();
        const stage = await mkdtemp(join(home, "stage-"));
        const prepare = (event: ExportReadyEvent) => stageBackup(event, stage, runbook);
        const backedUp = await runNotionHandoff(zipEvent, events, runbook.workflow, prepare, { onAttach: attach });
        expect(backedUp.footerTime).toBe(EXPORT_TIME);
        const originalPaths = [zip!.paths.html, zip!.paths.json];
        const stagedPaths = originalPaths.map((path) => join(stage, basename(path)));
        expect(attach.mock.calls.flat()).toEqual(stagedPaths);
        for (const original of originalPaths) {
          const staged = join(stage, basename(original));
          const originalBytes = await readFile(original);
          expect((await readFile(staged)).equals(originalBytes)).toBe(true);
          const attached = backedUp.row.files.get(staged);
          expect(Buffer.isBuffer(attached) && attached.equals(originalBytes)).toBe(true);
        }
        expect(backedUp.row.body.match(/^Screenshots: .*$/gm)).toEqual([`Screenshots: ${zip!.screenshots}`]);

        const zero = await runNotionHandoff(zeroEvent, events, runbook.workflow, prepare);
        const legacy = await runNotionHandoff(legacyEvent, events, runbook.workflow, prepare);
        for (const [event, backup] of [[zipEvent, backedUp], [zeroEvent, zero], [legacyEvent, legacy]] as const) {
          expect(backup.calls).toContainEqual({
            revision: event.revision, exportSequence: event.sequence, step: "summary_written", url: rowUrl,
          });
        }
        expect(zero.row.body.match(/^Screenshots: .*$/gm)).toEqual([`Screenshots: ${later!.screenshots}`]);
        expect(legacy.row.body).toBe(zero.row.body.replace(/^Screenshots: 0\n/m, ""));

        attach.mockClear();
        const mismatched = { ...zipEvent, paths: { ...zipEvent.paths, json: later!.paths.json } };
        const failureCalls: unknown[] = [];
        await expect(runNotionHandoff(mismatched, [mismatched], runbook.workflow, prepare, { onAttach: attach, calls: failureCalls }))
          .rejects.toThrow("Could not verify the export for backup.");
        expect(attach).not.toHaveBeenCalled();
        expect(failureCalls).toEqual([{
          revision: zipEvent.revision, exportSequence: zipEvent.sequence, step: "failed", note: "Could not verify the export for backup.",
        }]);
      } finally {
        vi.useRealTimers();
        await store.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
