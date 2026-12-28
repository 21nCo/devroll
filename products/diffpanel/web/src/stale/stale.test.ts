import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, reduceReviewDecisions, type ReviewDecisionItem, type ReviewDecisionOperation, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReviewClient, type ReviewReply } from "../lib/api";
import { formatDateTime } from "../lib/review";
import { reviewPath } from "../lib/route";
import { createHostClient, type RepositoryFolder } from "../settings/api";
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
  let beforeNextLoad: (() => void) | undefined;
  let delayNextCheckAnswer: (() => Promise<void>) | undefined;
  let loadWait: Promise<void> | undefined;
  let loads = 0;
  const heldLoads = new Map<number, Promise<void>>();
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
      const beforeLoad = beforeNextLoad;
      beforeNextLoad = undefined;
      beforeLoad?.();
      const snapshot = Response.json({ request, decisions, progress: [], replies, cursor: replies.length });
      loads += 1;
      const held = heldLoads.get(loads);
      loadStarted?.();
      await loadWait;
      await held;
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
      if (delayNextCheckAnswer) {
        const delay = delayNextCheckAnswer;
        delayNextCheckAnswer = undefined;
        const answer = Response.json({ decisions, basisCheck });
        await delay();
        return answer;
      }
      return Response.json({ decisions, basisCheck });
    }
    if (action === "refresh") return new Response(null, { status: 204 });
    if (action === "decide" || action === "change") apply({ type: action, itemId: body.itemId, actionId: body.actionId, decidedAt: updatedAt });
    else if (action === "submit-confirmed") {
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
    changeCodeEvidence(path: string) {
      basisChecks.code = [{
        status: "stale", repository: git.repo, ref: git.ref,
        change: { files: [{ path, additions: 1, deletions: 0 }], commits: [] },
      }];
    },
    moveOnNextLoad: (...itemIds: string[]) => { staleOnLoad = itemIds; },
    onNextLoad: (action: () => void) => { beforeNextLoad = action; },
    resubmit(submittedAt: string) {
      apply({ type: "reopen" });
      apply({ type: "submit", submittedAt });
    },
    changeUncheckedReason(reason: string) {
      basisChecks.blocked = [{ status: "not-rechecked", issue: "EXAMPLE-3", reason }];
    },
    pauseCheck: (pending: Promise<void>) => { checkWait = pending; },
    pauseNextCheckAnswer(pending: Promise<void>) {
      return new Promise<void>((resolve) => {
        delayNextCheckAnswer = () => {
          resolve();
          return pending;
        };
      });
    },
    pauseSubmit: (pending: Promise<void>) => { submitWait = pending; },
    failNextLoad: () => { failLoad = true; },
    holdLoadAfterThis(pending: Promise<void>) { heldLoads.set(loads + 2, pending); },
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
    expect(daemon.history.at(-1)).toEqual({
      action: "submit-confirmed",
      body: { revision: 2, seenStale: ["code"], confirmedDecisions: [{ itemId: "code", actionId: "keep", decidedAt: updatedAt }] },
    });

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
    expect(daemon.history.filter(({ action }) => action === "submit-confirmed")).toHaveLength(1);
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

  it("keeps evidence for the same submission and clears it after a hidden tab sees a resubmission", async () => {
    const daemon = setup(["code"]);
    await screen.findByText("src/sample.ts");
    await decide();
    await openSubmit();
    await confirmSubmit();
    await screen.findByTestId("submitted-view");
    await screen.findByText("src/sample.ts");

    daemon.reply();
    await screen.findByText("Test reply arrived during the check.");
    expect(screen.getByText("src/sample.ts")).toBeTruthy();

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      const submittedAgain = "2026-12-17T11:25:00Z";
      daemon.resubmit(submittedAgain);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));

      await within(screen.getByTestId("submitted-view")).findByText(formatDateTime(submittedAgain));
      expect(screen.getByRole("button", { name: "Stale 1" })).toBeTruthy();
      expect(screen.getByText("This item’s basis has changed since it was written.")).toBeTruthy();
      expect(screen.queryByText("src/sample.ts")).toBeNull();
    } finally {
      visibility.mockRestore();
    }
  });

  it("does not attach a late Submit's evidence to another submission with the same stale IDs", async () => {
    const daemon = setup(["code"]);
    await screen.findByText("src/sample.ts");
    await decide();
    await openSubmit();
    await waitFor(() => expect(sheet().getByRole("button", { name: "Submit" }).getAttribute("aria-disabled")).toBeNull());
    daemon.moveCodeAgain();
    const submittedAgain = "2026-12-17T11:25:00Z";
    daemon.onNextLoad(() => daemon.resubmit(submittedAgain));
    await confirmSubmit();

    await within(await screen.findByTestId("submitted-view")).findByText(formatDateTime(submittedAgain));
    expect(screen.getByRole("button", { name: "Stale 1" })).toBeTruthy();
    expect(screen.queryByText("src/sample.ts")).toBeNull();
    expect(screen.queryByText("src/new-sample.ts")).toBeNull();
  });

  it("clears open-snapshot details and unchecked reasons until the changed stale set is checked", async () => {
    const daemon = setup(["code"]);
    await screen.findByText("src/sample.ts");
    await pick(/Blocked checks/);
    expect(screen.getByText("EXAMPLE-3: No Linear key.")).toBeTruthy();
    await pick(/Code sample/);
    const check = pause();
    daemon.pauseCheck(check.pending);
    daemon.moveCodeAgain();
    daemon.changeUncheckedReason("Linear is unavailable.");
    daemon.moveOnNextLoad("code", "issue");
    daemon.reply();

    try {
      await screen.findByRole("button", { name: "Stale 2" });
      expect(screen.queryByText("src/sample.ts")).toBeNull();
      await pick(/Blocked checks/);
      expect(screen.queryByText("EXAMPLE-3: No Linear key.")).toBeNull();
      expect(screen.getByText("Re-checking item bases…")).toBeTruthy();
    } finally {
      check.release();
    }
    await screen.findByText("EXAMPLE-3: Linear is unavailable.");
    await pick(/Code sample/);
    await screen.findByText("src/new-sample.ts");
  });

  it("re-checks the newer stale set after a guarded Submit and waits for confirmation", async () => {
    const daemon = setup();
    await waitFor(() => expect(decisionButton().getAttribute("aria-disabled")).toBeNull());
    await decide();
    await openSubmit();
    await waitFor(() => expect(sheet().getByRole("button", { name: "Submit" }).getAttribute("aria-disabled")).toBeNull());

    daemon.move("code");
    daemon.moveOnNextLoad("issue");
    await confirmSubmit();
    await sheet().findByText("More items are stale. Review the updated list before submitting.");
    expect(sheet().getByTestId("submit-open").textContent).toContain("Issue sample · stale");
    expect(daemon.decisions().state).toBe("open");
    expect(daemon.history.slice(-2)).toEqual([
      { action: "submit-confirmed", body: { revision: 2, seenStale: [], confirmedDecisions: [{ itemId: "code", actionId: "keep", decidedAt: updatedAt }] } },
      { action: "recheck", body: { revision: 2 } },
    ]);

    await confirmSubmit();
    await screen.findByTestId("submitted-view");
    expect(daemon.history.at(-1)).toEqual({
      action: "submit-confirmed",
      body: { revision: 2, seenStale: ["issue"], confirmedDecisions: [{ itemId: "code", actionId: "keep", decidedAt: updatedAt }] },
    });
  });

  it.each([
    { title: "keeps matching guarded Submit details when an older automatic check answers afterwards", changesAgain: false },
    { title: "re-checks a stale set that changes while the superseded check settles", changesAgain: true },
  ])("$title", async ({ changesAgain }) => {
    const daemon = setup();
    await waitFor(() => expect(decisionButton().getAttribute("aria-disabled")).toBeNull());
    await decide();
    await openSubmit();
    await waitFor(() => expect(sheet().getByRole("button", { name: "Submit" }).getAttribute("aria-disabled")).toBeNull());

    const check = pause();
    const answer = pause();
    try {
      daemon.pauseCheck(check.pending);
      const checked = daemon.pauseNextCheckAnswer(answer.pending);
      daemon.moveOnNextLoad("code");
      daemon.reply();
      await screen.findByRole("button", { name: "Stale 1" });

      daemon.move("code", "issue");
      check.release();
      await checked;
      daemon.moveCodeAgain();
      await confirmSubmit();
      await sheet().findByText("More items are stale. Review the updated list before submitting.");
      expect(daemon.history.at(-1)).toEqual({
        action: "submit-confirmed",
        body: { revision: 2, seenStale: ["code"], confirmedDecisions: [{ itemId: "code", actionId: "keep", decidedAt: updatedAt }] },
      });
      await screen.findByText("src/new-sample.ts");

      const reloaded = new Promise<void>((resolve) => daemon.onNextLoad(resolve));
      // Another tab can persist a new stale list before the superseded check reloads the snapshot.
      if (changesAgain) daemon.moveOnNextLoad("code");
      await act(async () => {
        answer.release();
        await reloaded;
        // Let the snapshot response finish parsing before checking which evidence stayed visible.
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.queryByText("src/sample.ts")).toBeNull();
      if (changesAgain) {
        await waitFor(() => expect(daemon.history.at(-1)).toEqual({ action: "recheck", body: { revision: 2 } }));
        await waitFor(() => expect(screen.queryByText("Re-checking item bases…")).toBeNull());
        expect(screen.getByRole("button", { name: "Stale 1" })).toBeTruthy();
      }
      await screen.findByText("src/new-sample.ts");
    } finally {
      check.release();
      answer.release();
    }
  });

  it("shows a newer check's details when the Submit's snapshot read discarded the Submit's evidence", async () => {
    const daemon = setup();
    await waitFor(() => expect(decisionButton().getAttribute("aria-disabled")).toBeNull());
    await decide();
    await openSubmit();
    await waitFor(() => expect(sheet().getByRole("button", { name: "Submit" }).getAttribute("aria-disabled")).toBeNull());

    // The guarded Submit answers with one stale set, but its first snapshot read sees another and a newer check
    // restores the first while a later queued read is still in flight.
    const held = pause();
    daemon.move("code", "issue");
    daemon.moveCodeAgain();
    daemon.moveOnNextLoad("code");
    daemon.onNextLoad(() => {
      daemon.move("code", "issue");
      daemon.changeCodeEvidence("src/latest-sample.ts");
      daemon.holdLoadAfterThis(held.pending);
      daemon.reply();
    });
    try {
      await confirmSubmit();
      const checks = () => daemon.history.filter(({ action }) => action === "recheck").length;
      const before = checks();
      await waitFor(() => expect(checks()).toBeGreaterThan(before));
      held.release();
      await screen.findByText("src/latest-sample.ts");
      expect(screen.queryByText("src/new-sample.ts")).toBeNull();
    } finally {
      held.release();
    }
  });
});

describe("repository folder changes during a review", () => {
  const oldFolder = "/work/old-checkout";
  const newFolder = "/work/new-checkout";
  const lateGit = { ...git, repo: "example/late" } as const;
  const nativeDialog = Object.getOwnPropertyDescriptors(HTMLDialogElement.prototype);
  const gates: Array<ReturnType<typeof pause>> = [];
  const gate = () => {
    const entry = pause();
    gates.push(entry);
    return entry;
  };

  beforeEach(() => {
    // jsdom supplies the dialog element without its modal methods.
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true, value(this: HTMLDialogElement) { this.setAttribute("open", ""); } },
      close: { configurable: true, value(this: HTMLDialogElement) { this.removeAttribute("open"); this.dispatchEvent(new Event("close")); } },
    });
  });
  afterEach(() => {
    for (const entry of gates.splice(0)) entry.release();
    for (const method of ["showModal", "close"]) {
      if (nativeDialog[method]) Object.defineProperty(HTMLDialogElement.prototype, method, nativeDialog[method]);
      else Reflect.deleteProperty(HTMLDialogElement.prototype, method);
    }
  });

  const normalizeForTest = (value: string) => `/${value.split("/").filter((part) => part && part !== ".").join("/")}`;

  /** The daemon's answers for one review whose basis result depends on the saved checkout. */
  function folderDaemon(options: { folder: string | null; staleAnyCheckout?: boolean }) {
    const request: ReviewRequest = {
      schema: "diffpanel.review/1", reviewId, revision: 2, title: "Folder basis samples", createdAt,
      ask: "Decide the samples.", requestedBy: { agent: "test-agent" }, groups: [{ id: "samples", title: "Samples" }],
      items: [item("code", "Code sample", [git]), item("late", "Late sample", [lateGit]), item("other", "Other sample", [])],
    };
    let decisions = createReviewDecisions(request, "0".repeat(64));
    let folder: RepositoryFolder = { repository: git.repo, folder: options.folder, source: options.folder ? "found" : null };
    let lateStale = false;
    const checked: Array<string | null> = [];
    const checkGates = new Map<number, Promise<void>>();
    const failedChecks = new Set<number>();
    const folderWrites: string[] = [];
    const submitted: string[][] = [];
    const behavior: { saveReply?: "lost" | { status: number; message: string }; saveReplyGate?: Promise<void>; submit?: Promise<void>; warning?: string; unreadable?: boolean; listGate?: Promise<void>; listName?: string } = {};
    const staleFor = (entry: RepositoryFolder) => {
      const stale = entry.folder && (options.staleAnyCheckout || entry.source === "set") ? ["code"] : [];
      return lateStale && entry.folder ? [...stale, "late"] : stale;
    };
    const detailsFor = (entry: RepositoryFolder, stale: string[]) => ({
      items: stale.map((itemId) => ({ itemId, checks: [{
        status: "stale" as const, repository: git.repo, ref: git.ref,
        change: { files: [{ path: entry.folder === newFolder ? "src/new-sample.ts" : "src/sample.ts", additions: 1, deletions: 0 }], commits: [] },
      }] })),
    });
    const apply = (operation: ReviewDecisionOperation) => {
      const answer = reduceReviewDecisions(request, decisions, operation);
      if (!answer.ok) throw new Error(answer.reason);
      decisions = answer.decisions;
    };
    const base = `/api/reviews/${encodeURIComponent(reviewId)}`;
    const fetcher: typeof fetch = async (input, init) => {
      if (input === "/api/host") return Response.json({ editors: [], currentEditor: null, scannedAt: createdAt });
      if (input === "/api/settings") return Response.json({ editor: null });
      if (input === "/api/repositories") {
        if (behavior.unreadable) throw new TypeError("Failed to fetch");
        await behavior.listGate;
        return Response.json({ repositories: [
          { ...folder, repository: behavior.listName ?? folder.repository },
          { repository: "example/another", folder: "/test/another", source: "found" },
        ] });
      }
      if (input === "/api/repositories/folder") {
        const next = JSON.parse(String(init?.body)).folder as string;
        folderWrites.push(next);
        const reply = behavior.saveReply;
        if (typeof reply === "object") return Response.json({ error: { message: reply.message } }, { status: reply.status });
        folder = { ...folder, folder: normalizeForTest(next), source: "set" };
        await behavior.saveReplyGate;
        if (reply === "lost") throw new TypeError("Failed to fetch");
        return Response.json(behavior.warning === undefined ? { repositories: [folder] } : {
          repositories: [{ repository: "example/another", folder: null, source: null }, folder], warning: behavior.warning,
        });
      }
      if (input === "/api/reviews") return Response.json([]);
      if (input === base) return Response.json({ request, decisions, progress: [], replies: [], cursor: 0 });
      if (input === `${base}/recheck`) {
        const number = checked.push(folder.folder);
        const entry = folder;
        const stale = staleFor(entry);
        await checkGates.get(number);
        if (failedChecks.has(number)) return Response.json({ error: { message: "Check unavailable" } }, { status: 503 });
        apply({ type: "recheck", staleItemIds: stale });
        return Response.json({ decisions, basisCheck: detailsFor(entry, stale) });
      }
      const body = JSON.parse(String(init?.body));
      if (input === `${base}/decide`) apply({ type: "decide", itemId: body.itemId, actionId: body.actionId, decidedAt: updatedAt });
      else if (input === `${base}/accept-rest-confirmed`) apply({ type: "accept-rest", decidedAt: updatedAt });
      else if (input === `${base}/submit-confirmed`) {
        lateStale = true;
        submitted.push(body.seenStale);
        const entry = folder;
        const stale = staleFor(entry);
        apply({ type: "recheck", staleItemIds: stale });
        const basisCheck = detailsFor(entry, stale);
        await behavior.submit;
        if (stale.every((id) => body.seenStale.includes(id))) apply({ type: "submit", submittedAt: updatedAt });
        return Response.json({ ...decisions, basisCheck });
      } else throw new Error(`Unexpected request ${String(input)}`);
      return Response.json(decisions);
    };
    const client = createReviewClient(fetcher);
    client.watch = () => () => undefined;
    render(Shell, { client, hostClient: createHostClient(fetcher) });
    return {
      checked, folderWrites, submitted, behavior, decisions: () => decisions, folder: () => folder,
      holdCheck(number: number) {
        const entry = gate();
        checkGates.set(number, entry.pending);
        return entry;
      },
      failCheck: (...numbers: number[]) => numbers.forEach((number) => failedChecks.add(number)),
      passChecks: () => failedChecks.clear(),
    };
  }

  const rest = () => screen.getByRole<HTMLButtonElement>("button", { name: /^Accept the rest/ });
  const gated = () => rest().disabled && decisionButton().getAttribute("aria-disabled") === "true";
  async function openFolderEditor(action: "Set" | "Change") {
    await fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const settings = within(screen.getByRole("dialog", { name: "Settings" }));
    // Every repository the review cites is listed, so pick the row for the one with the sample checkout.
    const row = (await settings.findByText(git.repo)).closest("li")!;
    const edit = await within(row).findByRole("button", { name: `${action} folder for ${git.repo}` });
    await waitFor(() => expect(edit.getAttribute("aria-disabled")).toBeNull());
    await fireEvent.click(edit);
    return settings;
  }
  async function saveFolder(settings: ReturnType<typeof within>, value: string) {
    await fireEvent.input(settings.getByRole("textbox", { name: /^Folder for/ }), { target: { value } });
    await fireEvent.submit(settings.getByRole("button", { name: "Save folder" }).closest("form")!);
  }
  const closeSettings = (settings: ReturnType<typeof within>) => fireEvent.click(settings.getByRole("button", { name: "Close Settings" }));
  async function go(path: string) {
    history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  it("queues the new check behind an older one and keeps decisions waiting for the new result after Set", async () => {
    const daemon = folderDaemon({ folder: null });
    const older = daemon.holdCheck(1);
    const newer = daemon.holdCheck(2);
    await waitFor(() => expect(daemon.checked).toEqual([null]));

    const settings = await openFolderEditor("Set");
    await saveFolder(settings, newFolder);
    await settings.findByText(newFolder);
    await closeSettings(settings);
    // The new check does not start until the older one settles, and that answer cannot release the gate.
    expect(daemon.checked).toEqual([null]);
    expect(gated()).toBe(true);
    older.release();
    await waitFor(() => expect(daemon.checked).toEqual([null, newFolder]));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Re-checking item bases"));
    expect(gated()).toBe(true);
    await fireEvent.click(rest());
    await decide();
    expect(daemon.decisions().decisions).toEqual([]);

    newer.release();
    await screen.findByText("src/new-sample.ts");
    await waitFor(() => expect(gated()).toBe(false));
    await fireEvent.click(rest());
    const confirmation = within(screen.getByRole("dialog", { name: /^Accept the rest/ }));
    expect(confirmation.getByTestId("rest-skipped").textContent).toContain("Code sample");
    await fireEvent.click(confirmation.getByRole("button", { name: /^Accept 2/ }));
    expect(daemon.decisions().decisions).toMatchObject([{ itemId: "late", basis: "current" }, { itemId: "other", basis: "current" }]);
    await decide();
    expect(daemon.decisions().decisions).toContainEqual(expect.objectContaining({ itemId: "code", basis: "stale" }));
  });

  it("keeps the gate and offers a retry when the first check for a changed folder fails, even after navigating away and back", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(daemon.checked).toEqual([oldFolder]));
    await waitFor(() => expect(gated()).toBe(false));
    daemon.failCheck(2, 3);

    const settings = await openFolderEditor("Change");
    await saveFolder(settings, newFolder);
    await settings.findByText(newFolder);
    await closeSettings(settings);
    const retry = await screen.findByRole("button", { name: "Retry basis check" });
    expect(gated()).toBe(true);

    await go("/");
    await screen.findByText("Pick a review from the list.", { exact: false }).catch(() => undefined);
    await go(reviewPath(reviewId));
    await waitFor(() => expect(daemon.checked).toEqual([oldFolder, newFolder, newFolder]));
    const again = await screen.findByRole("button", { name: "Retry basis check" });
    expect(gated()).toBe(true);
    await fireEvent.click(rest());
    await decide();
    expect(daemon.decisions().decisions).toEqual([]);
    expect(retry.isConnected).toBe(false);

    daemon.passChecks();
    await fireEvent.click(again);
    await screen.findByText("src/new-sample.ts");
    await waitFor(() => expect(gated()).toBe(false));
    expect(screen.queryByRole("button", { name: "Retry basis check" })).toBeNull();
    await decide();
    expect(daemon.decisions().decisions).toMatchObject([{ itemId: "code", basis: "stale" }]);
  });

  it("keeps the repositories found before and shows the warning of a saved folder", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(gated()).toBe(false));
    daemon.behavior.warning = "Git was not found.";
    const settings = await openFolderEditor("Change");
    await saveFolder(settings, newFolder);
    await settings.findByText(newFolder);
    expect(settings.getByText("/test/another")).toBeTruthy();
    expect(settings.getByRole("alert").textContent).toContain("Git was not found.");
    expect(settings.queryByRole("textbox", { name: /^Folder for/ })).toBeNull();
  });

  it("completes a fresh check before decisions when the save reply is lost after the daemon committed", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(gated()).toBe(false));
    daemon.behavior.saveReply = "lost";
    const fresh = daemon.holdCheck(2);

    const settings = await openFolderEditor("Change");
    await saveFolder(settings, newFolder);
    // Reading the folders back confirms the saved checkout, so Settings shows it without an error.
    await settings.findByText(newFolder);
    expect(settings.queryByRole("alert")).toBeNull();
    await closeSettings(settings);
    await waitFor(() => expect(daemon.checked).toEqual([oldFolder, newFolder]));
    expect(gated()).toBe(true);
    await fireEvent.click(rest());
    await decide();
    expect(daemon.decisions().decisions).toEqual([]);

    fresh.release();
    await waitFor(() => expect(gated()).toBe(false));
    await decide();
    expect(daemon.decisions().decisions).toMatchObject([{ itemId: "code", basis: "stale" }]);
  });

  it("explains a lost save reply that cannot be confirmed and still re-checks the basis", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(gated()).toBe(false));
    daemon.behavior.saveReply = "lost";
    const fresh = daemon.holdCheck(2);

    const settings = await openFolderEditor("Change");
    daemon.behavior.unreadable = true;
    await saveFolder(settings, newFolder);
    expect((await settings.findByRole("alert")).textContent).toContain("could not be confirmed");
    expect(daemon.folderWrites).toEqual([newFolder]);
    await closeSettings(settings);
    await waitFor(() => expect(daemon.checked).toEqual([oldFolder, newFolder]));
    expect(gated()).toBe(true);
    await decide();
    expect(daemon.decisions().decisions).toEqual([]);

    // The check runs against whatever the daemon stored, so its result is safe to decide on.
    fresh.release();
    await waitFor(() => expect(gated()).toBe(false));
  });

  it("keeps a rejected folder attached to its edit and leaves the review's basis alone", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(gated()).toBe(false));
    daemon.behavior.saveReply = { status: 400, message: "Expected an absolute folder." };

    const settings = await openFolderEditor("Change");
    await saveFolder(settings, "relative/path");
    expect((await settings.findByRole("alert")).textContent).toContain("Expected an absolute folder.");
    expect(settings.getByRole<HTMLInputElement>("textbox", { name: /^Folder for/ }).value).toBe("relative/path");
    expect(daemon.checked).toEqual([oldFolder]);
    expect(gated()).toBe(false);
    await fireEvent.click(settings.getByRole("button", { name: "Cancel" }));
    expect(settings.queryByRole("alert")).toBeNull();

    await fireEvent.click(await settings.findByRole("button", { name: `Change folder for ${git.repo}` }));
    await saveFolder(settings, "relative/path");
    await settings.findByRole("alert");
    await closeSettings(settings);
    await fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const reopened = within(screen.getByRole("dialog", { name: "Settings" }));
    await fireEvent.click(await reopened.findByRole("button", { name: `Change folder for ${git.repo}` }));
    expect(reopened.queryByRole("alert")).toBeNull();
    expect(daemon.checked).toEqual([oldFolder]);
  });

  it("does not let a delayed Submit answer restore the old checkout's details", async () => {
    const daemon = folderDaemon({ folder: oldFolder, staleAnyCheckout: true });
    await screen.findByText("src/sample.ts");
    await waitFor(() => expect(gated()).toBe(false));
    await decide();
    await openSubmit();
    const submission = gate();
    daemon.behavior.submit = submission.pending;
    await confirmSubmit();
    await waitFor(() => expect(daemon.submitted).toEqual([["code"]]));

    const settings = await openFolderEditor("Change");
    await saveFolder(settings, newFolder);
    await settings.findByText(newFolder);
    await closeSettings(settings);
    await screen.findByText("src/new-sample.ts");
    expect(screen.queryByText("src/sample.ts")).toBeNull();

    // The daemon answers the earlier Submit with the same stale items, described for the old checkout.
    submission.release();
    await waitFor(() => expect(daemon.decisions().state).toBe("open"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("src/sample.ts")).toBeNull();
    expect(screen.getByText("src/new-sample.ts")).toBeTruthy();
  });
  it("keeps a review gated when the save reply arrives after returning to the review list", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(gated()).toBe(false));
    const reply = gate();
    daemon.behavior.saveReplyGate = reply.pending;
    daemon.failCheck(2);

    const settings = await openFolderEditor("Change");
    await saveFolder(settings, newFolder);
    await waitFor(() => expect(daemon.folderWrites).toEqual([newFolder]));
    await closeSettings(settings);
    await go("/");
    reply.release();
    await waitFor(() => expect(daemon.folder().folder).toBe(newFolder));
    await go(reviewPath(reviewId));
    // The open check for the saved checkout fails, and its result is the one the gate waits for.
    await waitFor(() => expect(daemon.checked).toEqual([oldFolder, newFolder]));
    await screen.findByRole("button", { name: "Retry basis check" });
    expect(gated()).toBe(true);
    daemon.passChecks();
    await fireEvent.click(screen.getByRole("button", { name: "Retry basis check" }));
    await waitFor(() => expect(gated()).toBe(false));
  });

  it("treats a normalized or padded folder as the saved one when the reply is lost", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(gated()).toBe(false));
    daemon.behavior.saveReply = "lost";

    const settings = await openFolderEditor("Change");
    await saveFolder(settings, `  /work//./new-checkout/  `);
    await settings.findByText(newFolder);
    expect(settings.queryByRole("alert")).toBeNull();
    expect(daemon.folderWrites).toEqual(["/work//./new-checkout/"]);
  });

  it("lists Settings folders from the review list and keeps cited rows when the list fails to load", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(gated()).toBe(false));
    daemon.behavior.unreadable = true;
    await fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    let settings = within(screen.getByRole("dialog", { name: "Settings" }));
    expect((await settings.findByRole("alert")).textContent).toContain("Could not refresh repository folders.");
    expect(settings.getByRole("button", { name: "Retry folders" })).toBeTruthy();
    expect(settings.getByRole("button", { name: `Change folder for ${git.repo}` })).toBeTruthy();
    await closeSettings(settings);

    daemon.behavior.unreadable = false;
    await go("/");
    await fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    settings = within(screen.getByRole("dialog", { name: "Settings" }));
    expect(await settings.findByText(oldFolder)).toBeTruthy();
  });
  it("holds Submit while a folder save is in flight", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(gated()).toBe(false));
    await decide();
    const reply = gate();
    daemon.behavior.saveReplyGate = reply.pending;
    const submit = screen.getByRole("button", { name: /^Submit/ });
    expect(submit.getAttribute("aria-disabled")).toBeNull();

    const settings = await openFolderEditor("Change");
    await saveFolder(settings, newFolder);
    await waitFor(() => expect(daemon.folderWrites).toEqual([newFolder]));
    await closeSettings(settings);
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    await fireEvent.click(submit);
    expect(screen.queryByRole("dialog", { name: /^Submit/ })).toBeNull();

    reply.release();
    await waitFor(() => expect(submit.getAttribute("aria-disabled")).toBeNull());
  });

  it("does not take a relative folder for the saved one when the reply is lost", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(gated()).toBe(false));
    daemon.behavior.saveReply = "lost";

    const settings = await openFolderEditor("Change");
    daemon.behavior.unreadable = false;
    await saveFolder(settings, "work/new-checkout");
    expect((await settings.findByRole("alert")).textContent).toContain("The folder was not saved.");
    expect(settings.getByRole<HTMLInputElement>("textbox", { name: /^Folder for/ }).value).toBe("work/new-checkout");
  });

  it("keeps an open folder edit when the host list spells the repository with different case", async () => {
    const daemon = folderDaemon({ folder: oldFolder });
    await waitFor(() => expect(gated()).toBe(false));
    const list = gate();
    daemon.behavior.listGate = list.pending;
    daemon.behavior.listName = "Example/Sample";

    const settings = await openFolderEditor("Change");
    await fireEvent.input(settings.getByRole("textbox", { name: /^Folder for/ }), { target: { value: "/work/draft" } });
    list.release();
    await settings.findByText("Example/Sample", { exact: false }).catch(() => undefined);
    await waitFor(() => expect(daemon.checked).toEqual([oldFolder]));
    expect(settings.getByRole<HTMLInputElement>("textbox", { name: /^Folder for/ }).value).toBe("/work/draft");
  });
});
