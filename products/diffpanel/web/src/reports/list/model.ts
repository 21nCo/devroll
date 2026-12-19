import type { Report, ReportBlock, ReportReceipt } from "diffpanel";
import type { ReportChange, StoredReview } from "../../lib/api";

export const REPORTS_TITLE = "This week's reports";

export function reportReadLabel({ request, decisions }: StoredReview): string | undefined {
  const total = request.items.filter((item) => item.type === "report").length;
  const read = decisions.reports?.filter((receipt) => receipt.readAt).length ?? 0;
  return total ? `${read} of ${total} ${total === 1 ? "report" : "reports"} read` : undefined;
}

function* blocksInOrder(blocks: readonly ReportBlock[]): Generator<ReportBlock> {
  for (const block of blocks) {
    yield block;
    if (block.type === "section" || block.type === "columns") yield* blocksInOrder(block.blocks);
  }
}

export function reportGlance(report: Report): Report["glance"] {
  if (report.glance) return report.glance;
  for (const block of blocksInOrder(report.blocks)) {
    if (block.type === "stats" && block.items.length) return block.items[0];
  }
}

export function attentionCount(report: Report): number {
  let count = 0;
  for (const block of blocksInOrder(report.blocks)) {
    if (block.type === "list" && block.style === "attention") count += block.items.length;
  }
  return count;
}

export interface ReceiptControls {
  receipt: ReportReceipt | undefined;
  locked: boolean;
  busy: boolean;
  onchange: (change: ReportChange) => void;
}
