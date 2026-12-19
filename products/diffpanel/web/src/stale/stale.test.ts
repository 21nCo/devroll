import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, reduceReviewDecisions, type ReviewDecisionItem, type ReviewDecisionOperation, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createReviewClient, type ReviewReply } from "../lib/api";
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

function pause() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { pending, release };
}

function setup(initial: string[] = [], options: { openingCheck?: Promise<void>; rejectOpeningCheck?: boolean } = {}) {
  const request: ReviewRequest = {
    schema: "diffpanel.review/1", reviewId, revision: 2, title: "Basis samples", createdAt,
    ask: "Decide the samples.", requestedBy: { agent: "test-agent" },
    groups: [{ id: "samples", title: "Samples" }],
    items: [
      item("code", "Code sample", [git]),
      item("issue", "Issue sample", [linear]),
      item("blocked", "Blocked checks", [{ ...git, repo: "example/other" }, { ...linear, issue: "EXAMPLE-3" }]),
    ],
  };
  let decisions = createReviewDecisions(request, "0".repeat(64));
  const basisChecks = { ...checks };
  let stale = initial;
  let checkWait = options.openingCheck;
  let rejectOpeningCheck = options.rejectOpeningCheck;
  let submitWait: Promise<void> | undefined;
  let failLoad = false;
  let staleOnLoad: string[] | undefined;
  let loadWait: Promise<void> | undefined;
  let loadStarted: (() => void) | undefined;
  const replies: ReviewReply[] = [];
  let notify: (reply: ReviewReply) => void = () => undefined;
  const history: Array<{ action: string; body: unknown }> = [];
  const apply = (operation: ReviewDecisionOperation) => {
    const answer = reduceReviewDecisions(request, decisions, operation);
    if (!answer.ok) throw new Error(answer.reason);
    decisions = answer.decisions;
  };
  const recheck = () => {
    apply({ type: "recheck", staleItemIds: stale });
    return { items: [...stale, "blocked"].map((itemId) => ({ itemId, checks: basisChecks[itemId] })) };
  };
  const base = `/api/reviews/${encodeURIComponent(reviewId)}`;
  const fetcher: typeof fetch = async (input, init) => {
    if (input === "/api/reviews") return Response.json([]);
    if (input === base) {
      if (failLoad) {
        failLoad = false;
        return Response.json({ error: { message: "Snapshot unavailable" } }, { status: 500 });
      }
      if (staleOnLoad) {
        stale = staleOnLoad;
        staleOnLoad = undefined;
        recheck();
      }
      const snapshot = Response.json({ request, decisions, progress: [], replies, cursor: replies.length });
      loadStarted?.();
      await loadWait;
      return snapshot;
    }
    const action = String(input).slice(base.length + 1);
    const body = JSON.parse(String(init?.body));
    history.push({ action, body });
    if (action === "recheck") {
      await checkWait;
      if (rejectOpeningCheck) {
        rejectOpeningCheck = false;
        return Response.json({ error: { code: "review_submitted", message: "Review is submitted" } }, { status: 409 });
      }
      const basisCheck = recheck();
      return Response.json({ decisions, basisCheck });
    }
    if (action === "refresh") return new Response(null, { status: 204 });
    if (action === "decide" || action === "change") apply({ type: action, itemId: body.itemId, actionId: body.actionId, decidedAt: updatedAt });
    else if (action === "submit") {
      await submitWait;
      const basisCheck = recheck();
      if (stale.every((id) => body.seenStale.includes(id))) apply({ type: "submit", submittedAt: updatedAt });
      return Response.json({ ...decisions, basisCheck });
    } else throw new Error(`Unexpected action ${action}`);
    return Response.json(decisions);
  };
  const client = createReviewClient(fetcher);
  client.watch = (_reviewId, _cursor, handlers) => {
    notify = (reply) => handlers.onevent({ ...reply, kind: "reply", reviewId, revision: 2, sequence: reply.id });
    return () => undefined;
  };
  render(Shell, { client });
  return {
    history,
    decisions: () => decisions,
    move: (...itemIds: string[]) => { stale = itemIds; },
    moveCodeAgain() {
      basisChecks.code = [{
        status: "stale", repository: git.repo, ref: git.ref,
        change: { files: [{ path: "src/new-sample.ts", additions: 1, deletions: 0 }], commits: [] },
      }];
    },
    moveOnNextLoad: (...itemIds: string[]) => { staleOnLoad = itemIds; },
    pauseCheck: (pending: Promise<void>) => { checkWait = pending; },
    pauseSubmit: (pending: Promise<void>) => { submitWait = pending; },
    failNextLoad: () => { failLoad = true; },
    pauseLoads(pending: Promise<void>) {
      loadWait = pending;
      return new Promise<void>((resolve) => { loadStarted = resolve; });
    },
    reply() {
      const reply = { id: 1, itemId: "code", text: "Test reply arrived during the check.", createdAt: updatedAt };
      replies.push(reply);
      notify(reply);
    },
  };
}

const pick = (name: RegExp) => fireEvent.click(within(screen.getByRole("navigation", { name: "Items" })).getByRole("button", { name }));
const decisionButton = () => within(screen.getByRole("group", { name: /^Decision for/ })).getByRole("button", { name: /^Keep it/ });
const decide = () => fireEvent.click(decisionButton());
async function openSubmit() {
  const button = screen.getByRole<HTMLButtonElement>("button", { name: /^Submit/ });
  await waitFor(() => expect(button.disabled).toBe(false));
  await fireEvent.click(button);
}
const sheet = () => within(screen.getByRole("dialog", { name: /^Submit/ }));
async function confirmSubmit() {
  const button = sheet().getByRole("button", { name: "Submit" });
  await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
  await fireEvent.click(button);
}

beforeEach(() => history.replaceState(null, "", reviewPath(reviewId)));
afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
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
    const refresh = await screen.findByRole("button", { name: "Ask the agent to re-check" });
    refresh.focus();
    await fireEvent.click(refresh);
    const requested = await screen.findByRole("button", { name: "Refresh requested" });
    expect(requested.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(requested);
    await fireEvent.click(requested);
    expect(daemon.history.filter(({ action }) => action === "refresh")).toHaveLength(1);
    expect(daemon.history.at(-1)).toEqual({ action: "refresh", body: { revision: 2, itemId: "code" } });

    expect(screen.getByText(/Decide anyway below/)).toBeTruthy();
    await decide();
    await screen.findByText("Decided on a stale basis");
    expect(daemon.decisions().decisions).toMatchObject([{ itemId: "code", actionId: "keep", basis: "stale" }]);
    expect(screen.getByTestId("count-stale").textContent).toBe("1");
  });

  it("waits for the opening check before allowing item decisions or accepting the rest", async () => {
    const check = pause();
    const daemon = setup(["code"], { openingCheck: check.pending });
    await screen.findByText("Re-checking item bases…");
    expect(decisionButton().getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("button", { name: /^Accept the rest/ }).hasAttribute("disabled")).toBe(true);
    await decide();
    expect(daemon.decisions().decisions).toEqual([]);

    check.release();
    await screen.findByText("src/sample.ts");
    await decide();
    expect(daemon.decisions().decisions).toMatchObject([{ itemId: "code", basis: "stale" }]);
  });

  it("reports an opening conflict when the review reloads open at the same revision", async () => {
    setup([], { rejectOpeningCheck: true });
    await screen.findByText("The review changed during the check.");
    expect(screen.queryByText("Re-checking item bases…")).toBeNull();
    expect(decisionButton().getAttribute("aria-disabled")).toBeNull();
  });

  it("re-checks details when a newer snapshot contains a different stale item list", async () => {
    const check = pause();
    const daemon = setup([], { openingCheck: check.pending });
    await screen.findByText("Re-checking item bases…");
    daemon.moveOnNextLoad("issue");
    check.release();

    await screen.findByRole("button", { name: "Stale 1" });
    await pick(/Issue sample/);
    const time = await screen.findByText(formatDateTime(updatedAt));
    expect(time.getAttribute("datetime")).toBe(updatedAt);
    expect(daemon.history.filter(({ action }) => action === "recheck")).toHaveLength(2);
  });

  it("shows newly stale decisions at opening and keeps the sheet open when another item moves at confirmation", async () => {
    const daemon = setup();
    await waitFor(() => expect(decisionButton().getAttribute("aria-disabled")).toBeNull());
    await decide();
    await waitFor(() => expect(daemon.decisions().decisions).toHaveLength(1));
    daemon.move("code");
    await openSubmit();
    expect((await sheet().findByTestId("submit-stale")).textContent).toContain("Code sample");
    expect(daemon.decisions().state).toBe("open");

    daemon.move("code", "issue");
    await confirmSubmit();
    await sheet().findByText("More items are stale. Review the updated list before submitting.");
    expect(sheet().getByTestId("submit-open").textContent).toContain("Issue sample · stale");
    expect(daemon.decisions().state).toBe("open");
    expect(daemon.history.at(-1)).toEqual({ action: "submit", body: { revision: 2, seenStale: ["code"] } });

    await confirmSubmit();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull());
    expect(daemon.decisions().state).toBe("submitted");
  });

  it("records the stale basis when the owner reaffirms the same action", async () => {
    const daemon = setup();
    await waitFor(() => expect(decisionButton().getAttribute("aria-disabled")).toBeNull());
    await decide();
    daemon.move("code");
    await openSubmit();
    await sheet().findByTestId("submit-stale");
    await fireEvent.click(sheet().getByRole("button", { name: "Keep reviewing" }));

    await decide();
    await screen.findByText("Decided on a stale basis");
    expect(daemon.decisions().decisions).toMatchObject([{ itemId: "code", actionId: "keep", basis: "stale" }]);
  });

  it("requires refreshing the sheet again when the guarded Submit snapshot cannot load", async () => {
    const daemon = setup();
    await waitFor(() => expect(decisionButton().getAttribute("aria-disabled")).toBeNull());
    await decide();
    await openSubmit();
    daemon.move("code");
    const submission = pause();
    daemon.pauseSubmit(submission.pending);
    await confirmSubmit();
    daemon.reply();
    await screen.findByText("Test reply arrived during the check.");
    daemon.failNextLoad();
    submission.release();

    const retry = await sheet().findByRole("button", { name: "Retry re-check" });
    expect(daemon.decisions().state).toBe("open");
    await fireEvent.click(retry);
    expect((await sheet().findByTestId("submit-stale")).textContent).toContain("Code sample");
    expect(daemon.history.filter(({ action }) => action === "submit")).toHaveLength(1);
  });

  it("shows the successful Submit's basis details after a failed snapshot load recovers", async () => {
    const daemon = setup(["code", "issue"]);
    await screen.findByText("src/sample.ts");
    await decide();
    await openSubmit();
    await waitFor(() => expect(sheet().getByRole("button", { name: "Submit" }).getAttribute("aria-disabled")).toBeNull());

    daemon.move("code");
    daemon.moveCodeAgain();
    daemon.failNextLoad();
    await confirmSubmit();
    await screen.findByText("Could not refresh this review: Snapshot unavailable");
    expect(daemon.decisions().state).toBe("submitted");

    daemon.reply();
    await screen.findByText("src/new-sample.ts");
    expect(screen.queryByText("src/sample.ts")).toBeNull();
  });

  it("shows the completed check in the Submit sheet after an overlapping snapshot reload", async () => {
    const daemon = setup();
    await waitFor(() => expect(decisionButton().getAttribute("aria-disabled")).toBeNull());
    await decide();
    const check = pause();
    daemon.pauseCheck(check.pending);
    daemon.move("code");
    await openSubmit();
    expect(sheet().getByRole("button", { name: "Submit" }).getAttribute("aria-disabled")).toBe("true");
    daemon.reply();
    await screen.findByText("Test reply arrived during the check.");

    const get = pause();
    const started = daemon.pauseLoads(get.pending);
    check.release();
    await started;
    expect(sheet().getByRole("button", { name: "Submit" }).getAttribute("aria-disabled")).toBe("true");
    get.release();
    expect((await sheet().findByTestId("submit-stale")).textContent).toContain("Code sample");
    await waitFor(() => expect(sheet().getByRole("button", { name: "Submit" }).getAttribute("aria-disabled")).toBeNull());
  });
});
