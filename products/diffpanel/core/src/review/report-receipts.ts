import { z } from "zod";
import { text, timestamp } from "./fields.js";
import type { ReportBlock } from "./report.js";
import { canonicalReviewJson, type ReviewRequest } from "./request.js";

const decisionAskSchema = z.strictObject({
  line: text,
  text,
  comment: z.string().optional(),
  at: timestamp,
});

export const reportReceiptSchema = z.strictObject({
  itemId: text,
  readAt: timestamp.optional(),
  acknowledgedAt: timestamp.optional(),
  decisionAsked: z.array(decisionAskSchema),
}).superRefine(({ decisionAsked }, ctx) => {
  const lines = new Set<string>();
  for (const [index, ask] of decisionAsked.entries()) {
    if (lines.has(ask.line)) {
      ctx.addIssue({ code: "custom", path: ["decisionAsked", index, "line"], message: "Duplicate ask for this line" });
    }
    lines.add(ask.line);
  }
});

export type ReportReceipt = z.infer<typeof reportReceiptSchema>;
type DecisionAsk = z.infer<typeof decisionAskSchema>;

export type ReportReceiptOperation = { itemId: string } & (
  | { type: "read-report" | "acknowledge-report"; at: string }
  | { type: "unacknowledge-report" }
  | { type: "ask-decision"; line: string; at: string; comment?: string }
  | { type: "withdraw-decision-ask"; line: string }
);

export type ReportReceiptEvent = { itemId: string } & (
  | { kind: "report_read" | "report_acknowledged"; at: string }
  | { kind: "report_unacknowledged" }
  | ({ kind: "decision_asked" } & DecisionAsk)
  | { kind: "decision_ask_withdrawn"; line: string }
);

type ReceiptResult =
  | { ok: true; receipt: ReportReceipt; event?: ReportReceiptEvent }
  | { ok: false; reason: "unknown-item" | "unknown-attention-line" | "invalid-timestamp" | "invalid-comment" };

function emptyReceipt(itemId: string): ReportReceipt {
  return { itemId, decisionAsked: [] };
}

function attentionLineText(blocks: readonly ReportBlock[], lineId: string): string | undefined {
  for (const block of blocks) {
    if (block.type === "section" || block.type === "columns") {
      const nested = attentionLineText(block.blocks, lineId);
      if (nested !== undefined) return nested;
    } else if (block.type === "list" && block.style === "attention") {
      const line = block.items.find(({ id }) => id !== undefined && id === lineId);
      if (line) return line.text;
    }
  }
  return undefined;
}

/** Order receipts by the current request and supply empty records for newly published or older stored reports. */
export function reportReceiptsForRequest(
  request: ReviewRequest, receipts: readonly ReportReceipt[] = [],
): ReportReceipt[] {
  const byItem = new Map(receipts.map((receipt) => [receipt.itemId, receipt]));
  return request.items.flatMap((item) => item.type === "report" ? [byItem.get(item.id) ?? emptyReceipt(item.id)] : []);
}

export function carryReportReceipts(previous: ReviewRequest, next: ReviewRequest, receipts: readonly ReportReceipt[] = []) {
  const reports = new Map(previous.items.filter((item) => item.type === "report").map((item) => [item.id, item]));
  const unchanged = new Set(next.items.filter((item) => {
    const before = reports.get(item.id);
    return item.type === "report" && before && canonicalReviewJson(before) === canonicalReviewJson(item);
  }).map(({ id }) => id));
  return receipts.filter(({ itemId }) => unchanged.has(itemId));
}

export function applyReportReceipt(
  request: ReviewRequest, receipts: readonly ReportReceipt[] | undefined, operation: ReportReceiptOperation,
): ReceiptResult {
  const { itemId } = operation;
  const item = request.items.find(({ id }) => id === itemId);
  if (item?.type !== "report") return { ok: false, reason: "unknown-item" };
  if (operation.type !== "unacknowledge-report" && operation.type !== "withdraw-decision-ask" &&
      !timestamp.safeParse(operation.at).success) return { ok: false, reason: "invalid-timestamp" };
  const receipt = receipts?.find((entry) => entry.itemId === itemId) ?? emptyReceipt(itemId);

  switch (operation.type) {
    case "read-report":
      if (receipt.readAt) return { ok: true, receipt };
      return {
        ok: true, receipt: { ...receipt, readAt: operation.at },
        event: { kind: "report_read", itemId, at: operation.at },
      };
    case "acknowledge-report":
      if (receipt.acknowledgedAt) return { ok: true, receipt };
      return {
        ok: true, receipt: { ...receipt, acknowledgedAt: operation.at },
        event: { kind: "report_acknowledged", itemId, at: operation.at },
      };
    case "unacknowledge-report": {
      if (!receipt.acknowledgedAt) return { ok: true, receipt };
      const next = { ...receipt };
      delete next.acknowledgedAt;
      return { ok: true, receipt: next, event: { kind: "report_unacknowledged", itemId } };
    }
    case "ask-decision":
    case "withdraw-decision-ask": {
      const { line } = operation;
      const lineText = attentionLineText(item.report.blocks, line);
      if (lineText === undefined) return { ok: false, reason: "unknown-attention-line" };
      const asked = receipt.decisionAsked.some((ask) => ask.line === line);
      if (operation.type === "withdraw-decision-ask") {
        if (!asked) return { ok: true, receipt };
        return {
          ok: true, receipt: { ...receipt, decisionAsked: receipt.decisionAsked.filter((ask) => ask.line !== line) },
          event: { kind: "decision_ask_withdrawn", itemId, line },
        };
      }
      if (operation.comment !== undefined && typeof operation.comment !== "string") {
        return { ok: false, reason: "invalid-comment" };
      }
      if (asked) return { ok: true, receipt };
      const ask: DecisionAsk = {
        line, text: lineText, ...(operation.comment?.trim() ? { comment: operation.comment } : {}), at: operation.at,
      };
      return {
        ok: true, receipt: { ...receipt, decisionAsked: [...receipt.decisionAsked, ask] },
        event: { kind: "decision_asked", itemId, ...ask },
      };
    }
  }
}
