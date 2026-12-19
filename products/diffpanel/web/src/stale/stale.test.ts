import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, reduceReviewDecisions, type ReviewDecisionItem, type ReviewDecisionOperation, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReviewClient } from "../lib/api";
import { formatDateTime } from "../lib/review";
import { reviewPath } from "../lib/route";
import Shell from "../shell/Shell.svelte";
import type { BasisCheck } from "./model";

const reviewId = "basis samples";
const createdAt = "2026-12-15T09:00:00Z";
const updatedAt = "2026-12-16T11:25:00Z";
const git = { kind: "git", repo: "example/sample", ref: "main", commit: "0000001" } as const;
const linear = { kind: "linear", issue: "EXAMPLE-2", updatedAt: createdAt } as const;
const checks: Record<string, BasisCheck[]> = {
  code: [{
    status: "stale", repository: git.repo, ref: git.ref,
    change: { files: [{ path: "src/sample.ts", additions: 7, deletions: 2 }], commits: [{ commit: "000000002abcdef", subject: "Change sample" }] },
  }],
  issue: [{ status: "stale", issue: linear.issue, updatedAt }],
  blocked: [
    { status: "not-rechecked", repository: "example/other", ref: "main", reason: "No folder is set for this repository." },
    { status: "not-rechecked", issue: "EXAMPLE-3", reason: "No Linear key." },
  ],
};

function item(id: string, title: string, basis: ReviewDecisionItem["basis"]): ReviewDecisionItem {
  return {
    id, title, basis, group: "samples", summary: "Choose a sample action.",
    actions: [
      { id: "keep", label: "Keep it", kind: "accept", outcome: "Keep the sample." },
      { id: "drop", label: "Drop it", kind: "reject", outcome: "Drop the sample." },
    ],
    recommended: "keep", recommendationReason: "Keep the sample for now.", comment: { requiredFor: [] },
  };
}

function setup(initial: string[] = []) {
  const request: ReviewRequest = {
    schema: "diffpanel.review/1", reviewId, revision: 2, title: "Basis samples", createdAt,
    ask: "Decide the samples.", requestedBy: { agent: "test-agent" },
    groups: [{ id: "samples", title: "Samples" }],
    items: [item("code", "Code sample", [git]), item("issue", "Issue sample", [linear]), item("blocked", "Blocked checks", [git, linear])],
  };
  let decisions = createReviewDecisions(request, "0".repeat(64));
  let stale = initial;
  const history: Array<{ action: string; body: unknown }> = [];
  const apply = (operation: ReviewDecisionOperation) => {
    const answer = reduceReviewDecisions(request, decisions, operation);
    if (!answer.ok) throw new Error(answer.reason);
    decisions = answer.decisions;
  };
  const recheck = () => {
    apply({ type: "recheck", staleItemIds: stale });
    return { items: [...stale, "blocked"].map((itemId) => ({ itemId, checks: checks[itemId] })) };
  };
  const base = `/api/reviews/${encodeURIComponent(reviewId)}`;
  const fetcher: typeof fetch = async (input, init) => {
    if (input === "/api/reviews") return Response.json([]);
    if (input === base) return Response.json({ request, decisions, progress: [], replies: [], cursor: 0 });
    const action = String(input).slice(base.length + 1);
    const body = JSON.parse(String(init?.body));
    history.push({ action, body });
    if (action === "recheck") {
      const basisCheck = recheck();
      return Response.json({ decisions, basisCheck });
    }
    if (action === "refresh") return new Response(null, { status: 204 });
    if (action === "decide") apply({ type: "decide", itemId: body.itemId, actionId: body.actionId, decidedAt: updatedAt });
    else if (action === "submit") {
      const basisCheck = recheck();
      if (stale.every((id) => body.seenStale.includes(id))) apply({ type: "submit", submittedAt: updatedAt });
      return Response.json({ ...decisions, basisCheck });
    } else throw new Error(`Unexpected action ${action}`);
    return Response.json(decisions);
  };
  const client = createReviewClient(fetcher);
  client.watch = () => () => undefined;
  render(Shell, { client });
  return { history, decisions: () => decisions, move: (...itemIds: string[]) => { stale = itemIds; } };
}

const pick = (name: RegExp) => fireEvent.click(within(screen.getByRole("navigation", { name: "Items" })).getByRole("button", { name }));
const decide = () => fireEvent.click(screen.getByRole("button", { name: /Keep it/ }));
const openSubmit = () => fireEvent.click(screen.getByRole("button", { name: /^Submit/ }));
const sheet = () => within(screen.getByRole("dialog", { name: /^Submit/ }));

beforeEach(() => history.replaceState(null, "", reviewPath(reviewId)));
afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("stale review items", () => {
  it("shows the changed git files, line counts and commits, and filters the stale items", async () => {
    const daemon = setup(["code", "issue"]);
    await screen.findByText("src/sample.ts");
    expect(screen.getByText("example/sample@main")).toBeTruthy();
    expect(screen.getByText("+7 −2")).toBeTruthy();
    expect(screen.getByText("000000002")).toBeTruthy();
    expect(daemon.history).toEqual([{ action: "recheck", body: { revision: 2 } }]);

    const filter = screen.getByRole("button", { name: "Stale 2" });
    await fireEvent.click(filter);
    expect(within(screen.getByRole("navigation", { name: "Items" })).queryByRole("button", { name: /Blocked checks/ })).toBeNull();
    await pick(/Issue sample/);
    const time = screen.getByText(formatDateTime(updatedAt));
    expect(time.closest("p")?.textContent).toContain("EXAMPLE-2 changed on");
    expect(time.getAttribute("datetime")).toBe(updatedAt);
  });

  it("gives the git and Linear reasons for individually unchecked bases", async () => {
    setup(["code"]);
    await screen.findByText("src/sample.ts");
    await pick(/Blocked checks/);
    const note = screen.getByText("Not re-checked").closest("[role=status]")!;
    expect(note.textContent).toContain("example/other@main: No folder is set for this repository.");
    expect(note.textContent).toContain("EXAMPLE-3: No Linear key.");
  });

  it("sends the refresh request for the shown revision and records a decision made anyway as stale", async () => {
    const daemon = setup(["code"]);
    await fireEvent.click(await screen.findByRole("button", { name: "Ask the agent to re-check" }));
    expect((await screen.findByRole("button", { name: "Refresh requested" })).hasAttribute("disabled")).toBe(true);
    expect(daemon.history.at(-1)).toEqual({ action: "refresh", body: { revision: 2, itemId: "code" } });

    expect(screen.getByText(/Decide anyway below/)).toBeTruthy();
    await decide();
    await screen.findByText("Decided on a stale basis");
    expect(daemon.decisions().decisions).toMatchObject([{ itemId: "code", actionId: "keep", basis: "stale" }]);
    expect(screen.getByTestId("count-stale").textContent).toBe("1");
  });

  it("shows newly stale decisions at opening and keeps the sheet open when another item moves at confirmation", async () => {
    const daemon = setup();
    await screen.findByRole("heading", { name: "Code sample" });
    await decide();
    await waitFor(() => expect(daemon.decisions().decisions).toHaveLength(1));
    daemon.move("code");
    await openSubmit();
    expect((await sheet().findByTestId("submit-stale")).textContent).toContain("Code sample");
    expect(daemon.decisions().state).toBe("open");

    daemon.move("code", "issue");
    await fireEvent.click(sheet().getByRole("button", { name: "Submit" }));
    await sheet().findByText("More items are stale. Review the updated list before submitting.");
    expect(sheet().getByTestId("submit-open").textContent).toContain("Issue sample · stale");
    expect(daemon.decisions().state).toBe("open");
    expect(daemon.history.at(-1)).toEqual({ action: "submit", body: { revision: 2, seenStale: ["code"] } });

    await fireEvent.click(sheet().getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull());
    expect(daemon.decisions().state).toBe("submitted");
  });
});
