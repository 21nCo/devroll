import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { hashReviewSnapshot, validateReviewRequest, type ReviewReportItem, type ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it } from "vitest";
import { createDiffpanelMcpServer } from "../mcp/server.js";
import { startReviewDaemon } from "../serve/index.js";

const reportSkillRoot = new URL("../../../skills/diffpanel-report/", import.meta.url);
const skillText = readFileSync(new URL("SKILL.md", reportSkillRoot), "utf8");
const agentMetadata = readFileSync(new URL("agents/openai.yaml", reportSkillRoot), "utf8");
const rawExample: unknown = JSON.parse(readFileSync(new URL("references/example-request.json", reportSkillRoot), "utf8"));

function parseExample(): ReviewRequest {
  const checked = validateReviewRequest(rawExample);
  expect(checked).toMatchObject({ valid: true, errors: [] });
  if (!checked.valid) throw new Error(checked.errors.join("; "));
  return structuredClone(checked.request);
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

  async function daemonRequest(path: string, body?: unknown) {
    const response = await fetch(`${daemon!.url}${path}`, {
      signal: AbortSignal.timeout(5_000),
      headers: { authorization: `Bearer ${daemon!.info.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    expect(response.status).toBe(200);
    return response.json();
  }

  async function fetchSeries(seriesId: string) {
    return await daemonRequest(`/api/series/${encodeURIComponent(seriesId)}`) as {
      id: string;
      title: string | null;
      instances: { reviewId: string; itemId: string; title: string; date: string }[];
    };
  }

  it("has a valid diffpanel.review/1 routine report example with series metadata, blocks and a decision ask", async () => {
    const request = parseExample();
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
    const week1 = parseExample();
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
    const bundleDecisionId = "ci-health:retry-nightly-upload";
    const decideSection = childReport.report.blocks.find((block) => block.type === "section" && block.id === "decide");
    if (decideSection?.type === "section") decideSection.blocks = [{ type: "decision", item: bundleDecisionId }];
    const bundleDecision = { ...structuredClone(week1.items[1]!), id: bundleDecisionId };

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
            blocks: [{ type: "report", to: "ci-health" }, { type: "decision", item: bundleDecisionId }],
          },
        },
        childReport,
        bundleDecision,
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

  it("preserves report receipts when answering an attention-line ask on a zero-decision report without modifying the report item", async () => {
    await startMcp();
    const request = parseExample();
    const report = firstReportItem(request);
    delete report.group;
    report.report.blocks = report.report.blocks.filter((block) => block.type !== "section");
    request.groups = [];
    request.items = [report];
    expect((await callTool("publish_review", { request })).isError).toBeFalsy();

    const askPath = `/api/reviews/${encodeURIComponent(request.reviewId)}/ask-decision`;
    await daemonRequest(askPath, { revision: 1, itemId: "ci-health", line: "nightly-upload-timeout", comment: "Increase timeout too?" });
    await daemonRequest(askPath, { revision: 1, itemId: "ci-health", line: "macos-queue", comment: "Add another runner?" });

    const next = structuredClone(request);
    next.revision = 2;
    next.groups.push({ id: "decisions", title: "Needs your decision" });
    next.items.push({
      id: "ci-health:ask-nightly-upload-timeout",
      group: "decisions",
      fromReport: "ci-health",
      title: "Raise nightly upload timeout to 3 minutes",
      summary: "Follow-up decision raised from the nightly-upload-timeout attention line.",
      actions: [
        { id: "raise", kind: "accept", label: "Raise timeout", outcome: "Increase timeout to 3 minutes." },
        { id: "keep", kind: "reject", label: "Keep current", outcome: "Keep the existing timeout." },
      ],
      recommended: "raise",
      recommendationReason: "Gives slow uploads margin without hiding hangs.",
      comment: { requiredFor: [] },
      basis: [],
    });
    const updated = await callTool("publish_review", { request: next });
    expect(updated.isError, JSON.stringify(updated.content)).toBeFalsy();

    const decisions = await callTool("get_decisions", { reviewId: request.reviewId });
    expect(decisions.isError, JSON.stringify(decisions.content)).toBeFalsy();
    const reports = (decisions.structuredContent as { reports: { itemId: string; decisionAsked: { line: string }[] }[] }).reports;
    expect(reports).toHaveLength(1);
    expect(reports[0]!.decisionAsked.map((entry) => entry.line)).toEqual(["nightly-upload-timeout", "macos-queue"]);
  }, 15_000);

  it("names every chart kind and the example that shows them", () => {
    for (const kind of ["bar", "line", "area", "stacked", "combined", "pie", "donut", "scatter", "timeline", "graph"]) {
      expect(skillText).toMatch(new RegExp(`^ {4}- .*\`${kind}\`.*: `, "m"));
    }
    const examplePath = "products/diffpanel/examples/reports/chart-kinds.json";
    expect(skillText).toContain(`\`${examplePath}\``);
    const example: unknown = JSON.parse(readFileSync(new URL("../../../examples/reports/chart-kinds.json", import.meta.url), "utf8"));
    expect(validateReviewRequest(example)).toMatchObject({ valid: true, errors: [] });
  });

  it("names publish_review, the series rule, Monday bundle guidance, attention asks, existing delivery, secrets and diffpanel-review", async () => {
    await startMcp();
    const { tools } = await client!.listTools();
    const toolNames = tools.map((tool) => tool.name);
    for (const tool of ["publish_review", "list_reviews", "get_decisions"]) {
      expect(toolNames).toContain(tool);
      expect(skillText).toContain(`\`${tool}\``);
    }
    expect(skillText).toMatch(/^name: diffpanel-report$/m);
    expect(skillText).toContain("report.series");
    expect(skillText).toContain("report.instanceDate");
    expect(skillText).toContain("<series-id>-<instanceDate>");
    expect(skillText).toContain("series_instance_conflict");
    expect(skillText).toContain("/api/series/<seriesId>");
    expect(skillText).toContain("Never retry your standalone draft under the holding review's `reviewId`");
    expect(skillText).toContain("monday-review-<YYYY-MM-DD>");
    expect(skillText).toContain("review_not_found");
    expect(skillText).toContain("report.parent");
    expect(skillText).toContain("required `text` and `dir`");
    expect(skillText).toContain("bar entries, pie and donut slices, scatter points, timeline rows and graph nodes");
    expect(skillText).toContain("decision_asked");
    expect(skillText).toContain("decision_ask_withdrawn");
    expect(skillText).toContain("reports[].decisionAsked");
    expect(skillText).toContain("omit `id` on `attention` lines");
    expect(skillText).toContain("canonically unchanged");
    expect(skillText).toContain("do not automatically remove it in a new revision");
    expect(skillText).toContain("fresh `get_decisions` (`reports[].decisionAsked`)");
    expect(skillText).toContain('ensure `{ "id": "decisions", "title": "Needs your decision" }` exists in `groups`');
    expect(skillText).toContain("diffpanel-review");
    expect(skillText).toContain("products/diffpanel/skills/diffpanel-review/SKILL.md");
    expect(skillText).toContain("Recover a lost publish response");
    expect(skillText).toContain("fromReport");
    expect(skillText).toContain("`/schema`");
    expect(skillText).toContain("products/diffpanel/examples/reports/monday-bundle.json");
    expect(skillText).toContain("products/diffpanel/examples/reports/vite-week.json");
    expect(skillText).toMatch(/Keep existing delivery/);
    expect(skillText).toMatch(/Orca item.*tron/i);
    expect(skillText).toMatch(/Never put secrets in a report/);
    expect(agentMetadata).toContain("$diffpanel-report");
  }, 15_000);
});
