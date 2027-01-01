import type { ReportBlock } from "diffpanel";
import { canDraw } from "./spec";

export const CHART_PATIENCE = 10_000;

export let barFittingHeight: typeof import("chartfn/layout").fittingHeight | undefined;
let loading: Promise<NonNullable<typeof barFittingHeight>> | undefined;

export function loadBarLayout() {
  return loading ??= import("chartfn/layout").then(({ fittingHeight }) => (barFittingHeight = fittingHeight), (error: unknown) => {
    // The next report asks again.
    loading = undefined;
    throw error;
  });
}

export function needsBarLayout(blocks: readonly ReportBlock[]): boolean {
  return blocks.some((block) => {
    if (block.type === "section" || block.type === "columns") return needsBarLayout(block.blocks);
    return block.type === "chart" && block.kind === "bar" && block.series.length > 0 && canDraw(block);
  });
}
