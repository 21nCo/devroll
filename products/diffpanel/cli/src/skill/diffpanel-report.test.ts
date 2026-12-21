import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { hashReviewSnapshot, validateReviewRequest, type ReviewReportItem, type ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "../mcp/daemon-client.js";
import { createDiffpanelMcpServer } from "../mcp/server.js";
import { registerTools } from "../mcp/tools.js";
import { startReviewDaemon } from "../serve/index.js";

const skillDir = new URL("../../../skills/diffpanel-report/", import.meta.url);
const skill = readFileSync(new URL("SKILL.md", skillDir), "utf8");
const agentMetadata = readFileSync(new URL("agents/openai.yaml", skillDir), "utf8");
const example: unknown = JSON.parse(readFileSync(new URL("references/example-request.json", skillDir), "utf8"));

function registeredToolNames(): string[] {
  const names: string[] = [];
  const server = { registerTool: (name: string) => void names.push(name) } as unknown as McpServer;
  registerTools({ server, client: {} as DaemonClient, onError: () => undefined });
  return names;
}

function validExample(): ReviewRequest {
  const validation = validateReviewRequest(example);
  if (!validation.valid) throw new Error(validation.errors.join("; "));
  return structuredClone(validation.request);
}

function firstReportItem(request: ReviewRequest): ReviewReportItem {
  const report = request.items.find((item): item is ReviewReportItem => item.type === "report");
  if (!report) throw new Error("Expected a report item in the example request");
  return report;
}

function nextPeriodRequest(base: ReviewRequest, date: string, previousAt: string): ReviewRequest {
  const next = structuredClone(base);
  const report = firstReportItem(next);
  const seriesId = report.report.series!.id;
  next.reviewId = `${seriesId}-${date}`;
  next.title = `CI health, week ending ${date}`;
  next.createdAt = `${date}T08:30:00Z`;
  report.report.instanceDate = date;
  report.report.run = { at: `${date}T08:30:00Z`, status: "success", previous: previousAt };
  return next;
}

describe("diffpanel-report skill", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>> | undefined;
  let client: Client | undefined;
  const unexpectedErrors: unknown[] = [];

  afterEach(async () => {
    client = undefined;
    daemon = undefined;
    const errors: unknown[] = [];
    while (cleanups.length > 0) {
      try {
        await cleanups.pop()!();
      } catch (error) {
        errors.push(error);
      }
    }
    expect(errors).toEqual([]);
    expect(unexpectedErrors.splice(0)).toEqual([]);
  });

  async function startMcp() {
    const dir = await mkdtemp(join(tmpdir(), "diffpanel-report-skill-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const started = await startReviewDaemon({ home: dir, port: 0, assets: join(dir, "web") });
    daemon = started;
    cleanups.push(() => started.close());
    const { server } = createDiffpanelMcpServer({ home: dir, onError: (error) => unexpectedErrors.push(error) });
    const mcpClient = new Client({ name: "diffpanel-report-skill-test", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), mcpClient.connect(clientSide)]);
    client = mcpClient;
    cleanups.push(() => mcpClient.close());
  }

  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    return await client!.callTool({ name, arguments: args }) as CallToolResult;
  }

  async function fetchSeries(seriesId: string) {
    const response = await fetch(`${daemon!.url}/api/series/${encodeURIComponent(seriesId)}`, {
      signal: AbortSignal.timeout(5_000),
      headers: { authorization: `Bearer ${daemon!.info.token}` },
    });
    expect(response.status).toBe(200);
    return response.json() as Promise<{
      id: string;
      title: string | null;
      instances: { reviewId: string; itemId: string; title: string; date: string }[];
    }>;
  }

  it("has a valid diffpanel.review/1 routine report example with series metadata, blocks and a decision ask", async () => {
    expect(validateReviewRequest(example)).toMatchObject({ valid: true, errors: [] });
    const request = validExample();
    expect(await hashReviewSnapshot(request)).toMatch(/^[a-f0-9]{64}$/);

    const report = firstReportItem(request);
    expect(report.report.series).toEqual({ id: "example-ci-health", title: "CI health" });
    expect(report.report.instanceDate).toBe("2026-01-05");
    expect(request.reviewId).toBe(`${report.report.series!.id}-${report.report.instanceDate}`);

    const blockTypes = [...new Set(report.report.blocks.map((block) => block.type))];
    expect(blockTypes).toEqual(expect.arrayContaining(["text", "stats", "columns", "table", "section", "link"]));
    expect(request.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "retry-nightly-upload", fromReport: report.id, group: "decisions" }),
    ]));
  });

  it("produces one series with two instances across two periods, enforces date uniqueness, and supports a Monday bundle", async () => {
    await startMcp();
    const week1 = validExample();
    const week1Report = firstReportItem(week1);
    const week2 = nextPeriodRequest(week1, "2026-01-12", week1Report.report.run!.at);
    expect(validateReviewRequest(week2)).toMatchObject({ valid: true, errors: [] });

    for (const req of [week1, week2]) {
      const published = await callTool("publish_review", { request: req });
      expect(published.isError, JSON.stringify(published.content)).toBeFalsy();
    }

    expect(await fetchSeries("example-ci-health")).toEqual({
      id: "example-ci-health",
      title: "CI health",
      instances: [
        { reviewId: "example-ci-health-2026-01-12", itemId: "ci-health", title: "CI health", date: "2026-01-12" },
        { reviewId: "example-ci-health-2026-01-05", itemId: "ci-health", title: "CI health", date: "2026-01-05" },
      ],
    });

    // A different reviewId reusing the same series and instanceDate is rejected; revising the same reviewId succeeds.
    const conflicting = structuredClone(week1);
    conflicting.reviewId = "duplicate-ci-health-2026-01-05";
    const conflictResult = await callTool("publish_review", { request: conflicting });
    expect(conflictResult.isError).toBe(true);
    expect(conflictResult.structuredContent).toMatchObject({ error: { code: "series_instance_conflict" } });

    const revised = structuredClone(week1);
    revised.revision = 2;
    const revisedResult = await callTool("publish_review", { request: revised });
    expect(revisedResult.isError, JSON.stringify(revisedResult.content)).toBeFalsy();
    expect((await fetchSeries("example-ci-health")).instances).toHaveLength(2);

    // Adding a routine's next run into a Monday bundle indexes both the main report's series and the child's series.
    const childReport = firstReportItem(nextPeriodRequest(week1, "2026-01-19", "2026-01-12T08:30:00Z"));
    childReport.report.parent = "weekly-pulse";
    const mondayBundle: ReviewRequest = {
      schema: "diffpanel.review/1",
      reviewId: "monday-review-2026-01-19",
      revision: 1,
      title: "Monday review, 12 January to 19 January",
      ask: "Two weekly reports and one decision ask.",
      requestedBy: { agent: "Example pulse routine" },
      createdAt: "2026-01-19T08:30:00Z",
      bundle: { title: "Monday review", main: "weekly-pulse", period: "12 Jan to 19 Jan" },
      groups: [
        { id: "reports", title: "This week's reports" },
        { id: "decisions", title: "Needs your decision" },
      ],
      items: [
        {
          id: "weekly-pulse",
          type: "report",
          group: "reports",
          title: "Weekly pulse",
          summary: "Weekly summary linking CI health.",
          report: {
            source: "Example pulse routine",
            icon: "pulse",
            series: { id: "example-weekly-pulse", title: "Weekly pulse" },
            instanceDate: "2026-01-19",
            run: { at: "2026-01-19T08:30:00Z", status: "success" },
            blocks: [{ type: "report", to: "ci-health" }, { type: "decision", item: "retry-nightly-upload" }],
          },
        },
        childReport,
        week1.items[1]!,
      ],
    };
    expect(validateReviewRequest(mondayBundle)).toMatchObject({ valid: true, errors: [] });
    const bundlePublished = await callTool("publish_review", { request: mondayBundle });
    expect(bundlePublished.isError, JSON.stringify(bundlePublished.content)).toBeFalsy();

    expect((await fetchSeries("example-ci-health")).instances.map((entry) => [entry.reviewId, entry.date])).toEqual([
      ["monday-review-2026-01-19", "2026-01-19"],
      ["example-ci-health-2026-01-12", "2026-01-12"],
      ["example-ci-health-2026-01-05", "2026-01-05"],
    ]);
    expect((await fetchSeries("example-weekly-pulse")).instances).toEqual([
      { reviewId: "monday-review-2026-01-19", itemId: "weekly-pulse", title: "Weekly pulse", date: "2026-01-19" },
    ]);
  }, 15_000);

  it("names publish_review, the series rule, Monday bundle guidance, existing delivery, secrets and diffpanel-review", () => {
    const tools = registeredToolNames();
    for (const tool of ["publish_review", "list_reviews", "get_decisions"]) {
      expect(tools).toContain(tool);
      expect(skill).toContain(`\`${tool}\``);
    }
    expect(skill).toMatch(/^name: diffpanel-report$/m);
    expect(skill).toContain("report.series");
    expect(skill).toContain("report.instanceDate");
    expect(skill).toContain("<series-id>-<instanceDate>");
    expect(skill).toContain("series_instance_conflict");
    expect(skill).toContain("monday-review-<YYYY-MM-DD>");
    expect(skill).toContain("report.parent");
    expect(skill).toContain("diffpanel-review");
    expect(skill).toContain("products/diffpanel/skills/diffpanel-review/SKILL.md");
    expect(skill).toContain("Recover a lost publish response");
    expect(skill).toContain("fromReport");
    expect(skill).toContain("`/schema`");
    expect(skill).toContain("products/diffpanel/examples/reports/monday-bundle.json");
    expect(skill).toContain("products/diffpanel/examples/reports/vite-week.json");
    expect(skill).toMatch(/Keep existing delivery/);
    expect(skill).toMatch(/Orca item.*tron/i);
    expect(skill).toMatch(/Never put secrets in a report/);
    expect(agentMetadata).toContain("$diffpanel-report");
  });
});
