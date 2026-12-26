import type { Report, ReportBlock } from "diffpanel";
import type { StoredReview } from "../../lib/api";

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

// Nothing changes a report in place: a new revision brings new report objects.
const attentionCounts = new WeakMap<Report, number>();

export function attentionCount(report: Report): number {
  const known = attentionCounts.get(report);
  if (known !== undefined) return known;
  let count = 0;
  for (const block of blocksInOrder(report.blocks)) {
    if (block.type === "list" && block.style === "attention") count += block.items.length;
  }
  attentionCounts.set(report, count);
  return count;
}
