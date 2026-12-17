import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createReviewDecisions, hashReviewSnapshot, reduceReviewDecisions, validateReviewRequest, type ReviewRequest } from "diffpanel";
import { describe, expect, it } from "vitest";
import type { DaemonClient } from "../mcp/daemon-client.js";
import { registerTools } from "../mcp/tools.js";

const skillDir = new URL("../../../skills/diffpanel-review/", import.meta.url);
const skill = readFileSync(new URL("SKILL.md", skillDir), "utf8");
const example: unknown = JSON.parse(readFileSync(new URL("references/example-request.json", skillDir), "utf8"));
const decidedAt = "2026-01-15T10:00:00Z";

function registeredToolNames(): string[] {
  const names: string[] = [];
  const server = { registerTool: (name: string) => void names.push(name) } as unknown as McpServer;
  registerTools({ server, client: {} as DaemonClient, onError: () => undefined });
  return names;
}

function validExample(): ReviewRequest {
  const validation = validateReviewRequest(example);
  if (!validation.valid) throw new Error(validation.errors.join("; "));
  return validation.request;
}

describe("diffpanel-review skill", () => {
  it("has a valid example request", async () => {
    expect(validateReviewRequest(example)).toMatchObject({ valid: true, errors: [] });
    expect(await hashReviewSnapshot(validExample())).toMatch(/^[a-f0-9]{64}$/);
  });

  it("quotes the summary line the example produces", async () => {
    const request = validExample();
    let decisions = createReviewDecisions(request, await hashReviewSnapshot(request));
    const steps = [
      { type: "decide", itemId: "log-format", actionId: "split", comment: "Fix the dashboards first.", decidedAt },
      { type: "accept-rest", decidedAt },
      { type: "submit", submittedAt: decidedAt },
    ] as const;
    for (const step of steps) {
      const result = reduceReviewDecisions(request, decisions, step);
      if (!result.ok) throw new Error(`${step.type} failed: ${result.reason}`);
      decisions = result.decisions;
    }
    expect(decisions.state).toBe("submitted");
    expect(decisions.summary).toBe("3 of 3 decided: 2 accept, 1 split.");
    expect(skill).toContain(`Review submitted: ${decisions.summary}`);
  });

  it("names every MCP tool the server registers", () => {
    const names = registeredToolNames();
    expect(names).toEqual(expect.arrayContaining([
      "publish_review", "get_decisions", "wait_for_decisions", "list_reviews", "mark_working", "mark_applied", "reply",
    ]));
    for (const name of names) expect(skill, name).toContain(`\`${name}\``);
  });

  it("tells agents to keep secrets out and that Diffpanel never posts", () => {
    expect(skill).toMatch(/Never put secrets in a review/);
    expect(skill).toMatch(/Diffpanel never writes where the ask lives/);
  });
});
