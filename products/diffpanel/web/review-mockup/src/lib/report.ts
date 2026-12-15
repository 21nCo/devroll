import { getContext, setContext } from "svelte";
import type { IconName } from "./icons";
import type { Block, Link, ListItem, Report, Stat } from "./schema";
import type { Review } from "./review.svelte";

const ICON: Record<string, IconName> = { pulse: "pulse", loop: "loop", robot: "robot", ci: "ci", users: "users", drift: "diff", report: "report" };
export const reportIcon = (name?: string): IconName => ICON[name ?? ""] ?? "report";

export const runLabel = (run?: Report["run"]): string =>
  run ? ({ success: "Ran", partial: "Partial run", failed: "Failed", held: "Didn't run" })[run.status] : "";

/** "Mon 14 Dec 10:46" in India time, the owner's zone and the one the routines report in. */
export const when = (iso: string): string =>
  new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }).replace(",", "");

/** Every block, sections and columns included, in reading order. */
export function* walk(blocks: Block[]): Generator<Block> {
  for (const b of blocks) {
    yield b;
    if (b.type === "section" || b.type === "columns") yield* walk(b.blocks);
  }
}

/** The headline numbers: the first stats block. */
export const stats = (r: Report): Stat[] => {
  for (const b of walk(r.blocks)) if (b.type === "stats") return b.items;
  return [];
};
export const glance = (r: Report): Stat | undefined => r.glance ?? stats(r)[0];

/** Attention lines on a report, as a count with the worst tone. */
export function attention(r: Report): { n: number; tone: "danger" | "warn" | "info" | null; items: ListItem[] } {
  const items: ListItem[] = [];
  for (const b of walk(r.blocks)) if (b.type === "list" && b.style === "attention") items.push(...b.items);
  const n = items.length;
  const tone = items.some((a) => a.tone === "danger") ? "danger" : items.some((a) => a.tone === "warn") ? "warn" : n ? "info" : null;
  return { n, tone, items };
}

const PROPER = new Set(["Orca", "Iterbar", "Skillplane", "Google", "CTA", "PRs"]);
/** "PRs merged" stays, "Task success" becomes "task success": for a label that follows a number. */
export const afterNumber = (label: string): string => {
  const first = label.split(/[\s,:]/)[0]!;
  return PROPER.has(first) || !/^[A-Z][a-z]/.test(label) ? label : label[0]!.toLowerCase() + label.slice(1);
};

/** Inline links in text: `[label](r:<item>)`, `[label](r:<item>#<anchor>)` or `[label](https://…)`. */
export function segments(text: string): ({ text: string; link?: Link })[] {
  const out: { text: string; link?: Link }[] = [];
  const re = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (let m; (m = re.exec(text)); ) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    const target = m[2]!;
    let link: Link;
    if (target.startsWith("r:")) {
      const [to, at] = target.slice(2).split("#");
      link = { to, ...(at ? { at } : {}) };
    } else link = { url: target };
    out.push({ text: m[1]!, link });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** DOM id for a report or an anchor inside it; the same in the app and in an HTML export. */
export const anchorId = (report: string, at?: string) => (at ? `r-${report}--${at}` : `r-${report}`);

/** How the shared renderer behaves: live in the app, or static in an HTML export. */
export interface RenderCtx {
  mode: "app" | "export";
  review: Review;
  href(link: Link): string;
  /** App only: follow a link in place. `from` is the report the link sits in, for Back. */
  go?(link: Link, e: MouseEvent, from?: string): void;
  actions: "light" | "read-only";
}
const KEY = Symbol("dp-render");
export const setRender = (ctx: RenderCtx) => setContext(KEY, ctx);
export const render = () => getContext<RenderCtx>(KEY);

/** Report ids from the bundle's main report down to this one, for breadcrumbs. */
export function trail(review: Review, id: string): string[] {
  const out: string[] = [];
  let cur: string | undefined = id;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    out.unshift(cur);
    const it = review.items.find((i) => i.id === cur);
    cur = it?.type === "report" ? it.report?.parent : it?.fromReport;
  }
  return out;
}
