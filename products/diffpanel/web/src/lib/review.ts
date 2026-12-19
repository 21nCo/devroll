import { isDecisionItem, type ReviewRequest } from "diffpanel";
import type { StoredReview } from "./api.js";

export type DecisionKind = "accept" | "custom" | "later" | "reject";
export const DECISION_KINDS: readonly DecisionKind[] = ["accept", "custom", "later", "reject"];

export interface Progress {
  decided: number;
  total: number;
  byKind: Record<DecisionKind, number>;
}

export function reviewProgress({ request, decisions }: StoredReview): Progress {
  // Report items are read-only: they are never open or decided.
  const items = new Set(request.items.filter(isDecisionItem).map((item) => item.id));
  const byKind: Record<DecisionKind, number> = { accept: 0, custom: 0, later: 0, reject: 0 };
  let decided = 0;
  for (const decision of decisions.decisions) {
    if (!items.has(decision.itemId)) continue;
    decided += 1;
    byKind[decision.kind] += 1;
  }
  return { decided, total: items.size, byKind };
}

const ORIGIN_SOURCES: Record<NonNullable<ReviewRequest["origin"]>["kind"], string> = {
  "orca-item": "Orca",
  "linear-issue": "Linear",
  "github-pr": "GitHub",
  url: "",
};

/** The origin's source name, for example "Orca" for an Orca item, or the link's host for a plain URL. */
export function originSource(origin: NonNullable<ReviewRequest["origin"]>): string {
  const named = ORIGIN_SOURCES[origin.kind];
  if (named) return named;
  try {
    return new URL(origin.url).host;
  } catch {
    return "Link";
  }
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function formatDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}
