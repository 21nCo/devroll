import type { IconName } from "./icons";
import type { Report } from "./schema";

const ICON: Record<string, IconName> = { pulse: "pulse", loop: "loop", robot: "robot", ci: "ci", users: "users", drift: "diff" };
export const reportIcon = (name?: string): IconName => ICON[name ?? ""] ?? "report";

export const runLabel = (run: Report["run"]): string =>
  ({ success: "Ran", partial: "Partial run", failed: "Failed", held: "Didn't run" })[run.status];

/** "Mon 14 Dec, 10:46" in India time, the owner's zone and the one the routines report in. */
export const when = (iso: string): string =>
  new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }).replace(",", "");

/** Attention lines on a report, as a count with the worst tone. */
export function attention(r: Report): { n: number; tone: "danger" | "warn" | "info" | null } {
  const n = r.attention.length;
  const tone = r.attention.some((a) => a.tone === "danger") ? "danger" : r.attention.some((a) => a.tone === "warn") ? "warn" : n ? "info" : null;
  return { n, tone };
}

/** "PRs merged" stays, "Task success" becomes "task success": for a label that follows a number. */
const PROPER = new Set(["Orca", "Iterbar", "Skillplane", "Google", "CTA", "PRs"]);
export const afterNumber = (label: string): string => {
  const first = label.split(/[\s,:]/)[0]!;
  return PROPER.has(first) || !/^[A-Z][a-z]/.test(label) ? label : label[0]!.toLowerCase() + label.slice(1);
};
