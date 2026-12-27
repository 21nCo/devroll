import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { createReviewDecisions, reduceReviewDecisions, type ReviewDecisionItem, type ReviewDecisionOperation, type ReviewReportItem, type ReviewRequest } from "diffpanel";
import { afterEach, expect, it } from "vitest";
import { createReviewClient, type StoredReview } from "../../../lib/api";
import { reviewPath } from "../../../lib/route";
import DecisionBar from "../../../review/DecisionBar.svelte";
import decisionBarSource from "../../../review/DecisionBar.svelte?raw";
import Shell from "../../../shell/Shell.svelte";

const AT = "2026-12-16T09:30:00.000Z";
const TITLE = "Update the sample";
const REPORT = "Sample report";
const ITEM_ID = "sample-item";
const COMMENT = "Keep the original example as well.";
const sampleReport: ReviewReportItem = {
  id: "sample-report", type: "report", group: "sample", title: REPORT, summary: "A synthetic report.",
  report: { source: "sample-agent", blocks: [{ type: "decision", item: ITEM_ID }] },
};
const sampleRequest: ReviewRequest = {
  schema: "diffpanel.review/1", reviewId: "sample-inline-decision", revision: 2, title: "Sample review",
  ask: "Review the sample update.", requestedBy: { agent: "sample-agent" }, createdAt: AT,
  groups: [{ id: "sample", title: "Sample changes" }],
  items: [
    sampleReport,
    {
      id: ITEM_ID, group: "sample", title: TITLE, summary: "Update the example.", fromReport: "sample-report",
      actions: [
        { id: "accept", kind: "accept", label: "Accept", outcome: "Update the example as proposed." },
        { id: "revise", kind: "custom", label: "Revise", outcome: "Revise the sample before updating it." },
      ],
      recommended: "accept", recommendationReason: "It is easier to read.", comment: { requiredFor: ["revise"] },
      evidence: [{ type: "link", label: "Sample evidence", url: "https://example.test/evidence" }],
      basis: [],
    },
  ],
};

async function openReview(request = sampleRequest) {
  let review: StoredReview = {
    request, decisions: createReviewDecisions(request, "0".repeat(64)), progress: [], replies: [], cursor: 0,
  };
  const writes: { type: string; body: Record<string, unknown> }[] = [];
  const path = `/api/reviews/${request.reviewId}`;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === "/api/reviews") return Response.json([]);
    if (url === path) return Response.json(review);
    if (!url.startsWith(`${path}/`) || init?.method !== "POST" || typeof init.body !== "string") {
      return new Response(null, { status: 404 });
    }
    const type = url.slice(path.length + 1);
    const body = JSON.parse(init.body) as { revision: number } & Record<string, unknown>;
    if (type !== "read-report") writes.push({ type, body });
    if (body.revision !== request.revision) return new Response(null, { status: 409 });
    const operationType = type === "accept-rest-confirmed" ? "accept-rest" : type === "submit-confirmed" ? "submit" : type;
    const operation = { type: operationType, ...body, at: AT, decidedAt: AT, submittedAt: AT } as ReviewDecisionOperation;
    const result = reduceReviewDecisions(request, review.decisions, operation);
    if (!result.ok) return Response.json({ error: { message: result.reason } }, { status: 409 });
    review = { ...review, decisions: result.decisions, cursor: review.cursor + 1 };
    return Response.json(review.decisions);
  };
  const client = createReviewClient(fetcher, () => ({ close() {} }) as EventSource);
  history.replaceState(null, "", reviewPath(request.reviewId));
  render(Shell, { client });
  await screen.findByRole("heading", { level: 1, name: request.title });
  return writes;
}

const reportBlock = () => within(screen.getByRole("region", { name: TITLE }));
const evidence = () => within(screen.getByRole("article", { name: TITLE }));
const itemList = () => within(screen.getByRole("region", { name: "Sample changes" }));
const row = () => itemList().getByRole("button", { name: new RegExp(TITLE) });
const showReport = () => fireEvent.click(within(screen.getByRole("region", { name: "Report cards" })).getByRole("button", { name: new RegExp(REPORT) }));
const accept = { type: "decide", body: { revision: 2, itemId: ITEM_ID, actionId: "accept" } };

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

it("sends one decision from the report, updates the list, and shows a later list change in the report", async () => {
  const writes = await openReview();
  await showReport();
  expect(reportBlock().getByText("It is easier to read.", { exact: false })).toBeTruthy();
  await fireEvent.click(reportBlock().getByRole("button", { name: /^Accept/ }));
  await itemList().findByRole("button", { name: /Update the sample Accept/ });
  expect(writes).toEqual([accept]);

  await fireEvent.click(row());
  expect(evidence().getByRole("button", { name: /^Accept/ }).getAttribute("aria-pressed")).toBe("true");
  await fireEvent.input(evidence().getByRole("textbox"), { target: { value: COMMENT } });
  await fireEvent.click(evidence().getByRole("button", { name: "Revise" }));
  await evidence().findByText(COMMENT);
  await showReport();
  expect(reportBlock().getByRole("button", { name: "Revise" }).getAttribute("aria-pressed")).toBe("true");
  expect(reportBlock().getByRole<HTMLTextAreaElement>("textbox").value).toBe(COMMENT);
  expect(writes).toEqual([accept, { type: "change", body: { revision: 2, itemId: ITEM_ID, actionId: "revise", comment: COMMENT } }]);
});

it("sends one decision from the list and clears it from the report", async () => {
  const writes = await openReview();
  await fireEvent.click(evidence().getByRole("button", { name: /^Accept/ }));
  await evidence().findByRole("button", { name: "Clear decision" });
  expect(writes).toEqual([accept]);

  await showReport();
  expect(reportBlock().getByRole("button", { name: /^Accept/ }).getAttribute("aria-pressed")).toBe("true");
  await fireEvent.click(reportBlock().getByRole("button", { name: "Clear decision" }));
  await itemList().findByRole("button", { name: /Update the sample Recommended/ });
  await fireEvent.click(row());
  expect(evidence().getByRole("button", { name: /^Accept/ }).getAttribute("aria-pressed")).toBe("false");
  expect(writes).toEqual([accept, { type: "clear", body: { revision: 2, itemId: ITEM_ID } }]);
});

it("requires a comment in the block and keeps its draft when opening evidence", async () => {
  const writes = await openReview();
  await fireEvent.click(screen.getByRole("button", { name: /^Decided 0$/ }));
  await showReport();
  await fireEvent.click(reportBlock().getByRole("button", { name: "Revise" }));
  expect(reportBlock().getByRole("alert").textContent).toContain("Add a comment to choose Revise");
  expect(writes).toEqual([]);

  await fireEvent.input(reportBlock().getByRole("textbox"), { target: { value: COMMENT } });
  await fireEvent.click(reportBlock().getByRole("link", { name: "Open with evidence" }));
  expect(row().getAttribute("aria-current")).toBe("true");
  expect(evidence().getByRole("link", { name: "Sample evidence" })).toBeTruthy();
  expect(document.activeElement).toBe(evidence().getByRole("heading", { name: TITLE }));
  expect(evidence().getByRole<HTMLTextAreaElement>("textbox").value).toBe(COMMENT);
  expect(writes).toEqual([]);
});

it("clears a required-comment warning when another block supplies the comment", async () => {
  const report = { ...sampleReport.report, blocks: [...sampleReport.report.blocks, ...sampleReport.report.blocks] };
  const writes = await openReview({ ...sampleRequest, items: [{ ...sampleReport, report }, ...sampleRequest.items.slice(1)] });
  await showReport();
  const [first, second] = screen.getAllByRole("region", { name: TITLE }).map((block) => within(block));
  await fireEvent.click(first!.getByRole("button", { name: "Revise" }));
  expect(first!.getByRole("alert").textContent).toContain("Add a comment to choose Revise");
  await fireEvent.input(second!.getByRole("textbox"), { target: { value: COMMENT } });
  expect(first!.queryByRole("alert")).toBeNull();
  expect(first!.getByRole("textbox").getAttribute("aria-invalid")).toBe("false");
  expect(writes).toEqual([]);
});

it("shows the stored comment after Submit and restores the unsaved draft after Reopen", async () => {
  const writes = await openReview();
  await showReport();
  await fireEvent.input(reportBlock().getByRole("textbox"), { target: { value: COMMENT } });
  await fireEvent.click(reportBlock().getByRole("button", { name: "Revise" }));
  await reportBlock().findByRole("button", { name: "Clear decision" });
  const draft = "An unsaved draft.";
  await fireEvent.input(reportBlock().getByRole("textbox"), { target: { value: draft } });
  await fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  const sheet = screen.getByRole("dialog", { name: "Submit 1 decision" });
  await fireEvent.click(within(sheet).getByRole("button", { name: "Submit" }));
  await screen.findByTestId("submitted-view");

  const choice = reportBlock().getByRole<HTMLButtonElement>("button", { name: "Revise" });
  const comment = reportBlock().getByRole<HTMLTextAreaElement>("textbox");
  expect(choice.disabled).toBe(true);
  expect(choice.getAttribute("aria-pressed")).toBe("true");
  expect(comment.disabled).toBe(true);
  expect(comment.value).toBe(COMMENT);
  expect(reportBlock().queryByRole("button", { name: "Clear decision" })).toBeNull();
  expect(writes.map(({ type }) => type)).toEqual(["decide", "submit-confirmed"]);

  await fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
  await reportBlock().findByRole("button", { name: "Save comment" });
  expect(comment.value).toBe(draft);
  expect(comment.disabled).toBe(false);
});

it("hides the required-comment prompt once the review is submitted", async () => {
  const other = { ...sampleRequest.items[1]!, id: "other-item", title: "Update the other sample" } as ReviewRequest["items"][number];
  const report = { ...sampleReport.report, blocks: [...sampleReport.report.blocks, { type: "decision" as const, item: other.id }] };
  const writes = await openReview({ ...sampleRequest, items: [{ ...sampleReport, report }, sampleRequest.items[1]!, other] });
  await showReport();
  const otherBlock = within(screen.getByRole("region", { name: other.title }));
  await fireEvent.click(otherBlock.getByRole("button", { name: /^Accept/ }));
  await otherBlock.findByRole("button", { name: "Clear decision" });
  const decided = { type: "decide", body: { revision: 2, itemId: other.id, actionId: "accept" } };

  await fireEvent.click(reportBlock().getByRole("button", { name: "Revise" }));
  expect(reportBlock().getByRole("alert").textContent).toContain("Add a comment to choose Revise");
  expect(reportBlock().getByRole("textbox").getAttribute("aria-invalid")).toBe("true");
  expect(writes).toEqual([decided]);

  await fireEvent.click(screen.getByRole("button", { name: "Submit 1" }));
  await fireEvent.click(within(screen.getByRole("dialog", { name: "Submit 1 decision" })).getByRole("button", { name: "Submit" }));
  await screen.findByTestId("submitted-view");
  expect(reportBlock().queryByRole("alert")).toBeNull();
  expect(reportBlock().getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(true);
  expect(reportBlock().getByRole("textbox").getAttribute("aria-invalid")).toBe("false");
  expect(reportBlock().getByRole<HTMLButtonElement>("button", { name: "Revise" }).disabled).toBe(true);
  const chosen = otherBlock.getByRole<HTMLButtonElement>("button", { name: /^Accept/ });
  expect(chosen.disabled).toBe(true);
  expect(chosen.getAttribute("aria-pressed")).toBe("true");

  await fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
  await otherBlock.findByRole("button", { name: "Clear decision" });
  await fireEvent.click(reportBlock().getByRole("button", { name: "Revise" }));
  expect(reportBlock().getByRole("alert").textContent).toContain("Add a comment to choose Revise");
  expect(writes.filter(({ body }) => body.itemId === ITEM_ID)).toEqual([]);
});

it("asks for no comment while the bar is locked, and asks again when a failed Submit unlocks it", async () => {
  const item = sampleRequest.items[1] as ReviewDecisionItem;
  const changes: unknown[] = [];
  const props = { item, decision: undefined, busy: false, error: null, draft: null, ondraft: () => {}, onchange: (change: unknown) => changes.push(change) };
  const { rerender } = render(DecisionBar, { ...props, locked: false });
  const comment = screen.getByRole("textbox", { name: "Comment for the agent" });
  expect(comment.getAttribute("placeholder")).toContain("needed for Revise");
  await fireEvent.click(screen.getByRole("button", { name: "Revise" }));
  expect(screen.getByRole("alert").textContent).toContain("Add a comment to choose Revise");

  await rerender({ locked: true });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(comment.getAttribute("aria-invalid")).toBe("false");
  expect(comment.getAttribute("placeholder")).toBeNull();

  await rerender({ locked: false });
  expect(screen.getByRole("alert").textContent).toContain("Add a comment to choose Revise");
  expect(comment.getAttribute("aria-invalid")).toBe("true");
  expect(comment.getAttribute("placeholder")).toContain("needed for Revise");
  expect(changes).toEqual([]);
});

it("takes the spacing and minimum height of the action buttons from the tokens, with the same size without a theme", () => {
  // The test page has no styles, so this reads the rules themselves.
  const value = (selector: string, property: string) => decisionBarSource
    .split(`\n  ${selector} {`)[1]?.split("}")[0]?.match(new RegExp(`[\\s;]${property}: ([^;]+);`))?.[1];
  expect(value(".act", "padding")).toBe("var(--uifn-space-1, 4px) var(--uifn-space-3, 12px)");
  expect(value(".act", "min-height")).toBe("var(--uifn-control-size-sm, 32px)");
  expect(value(".label", "gap")).toBe("3px var(--uifn-space-2, 8px)");
});
