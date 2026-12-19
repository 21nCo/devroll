import type { Report, ReportBlock, ReportLink, ReviewReportItem, ReviewRequestItem } from "diffpanel";
import { getContext, setContext } from "svelte";
import { safeHref } from "../evidence/model";
import type { IconName } from "../shell/icons";

// The shared report renderer's model. Everything here returns plain strings; the components render them as text, so
// nothing from a request is ever interpreted as HTML.

export type RunStatus = NonNullable<Report["run"]>["status"];
export type StatsBlock = Extract<ReportBlock, { type: "stats" }>;
export type ListBlock = Extract<ReportBlock, { type: "list" }>;
export type ChecklistBlock = Extract<ReportBlock, { type: "checklist" }>;
export type SectionBlock = Extract<ReportBlock, { type: "section" }>;
export type Tone = NonNullable<StatsBlock["items"][number]["tone"]>;
export type Direction = "up" | "down" | "flat" | "new";

/** Blocks that render once their own pieces land: until then the renderer shows a placeholder naming them. */
export const PLACEHOLDER_BLOCKS = ["chart", "table", "report", "decision"] as const;
export type PlaceholderBlock = Extract<ReportBlock, { type: (typeof PLACEHOLDER_BLOCKS)[number] }>;
export const isPlaceholder = (block: ReportBlock): block is PlaceholderBlock =>
  (PLACEHOLDER_BLOCKS as readonly string[]).includes(block.type);

export function isReportItem(item: ReviewRequestItem): item is ReviewReportItem {
  return item.type === "report";
}

const RUN_LABELS: Record<RunStatus, string> = { success: "Ran", partial: "Partial run", failed: "Failed", held: "Didn't run" };
const RUN_ICONS: Record<RunStatus, IconName> = { success: "check", partial: "warning", failed: "warning", held: "pause" };
export const runLabel = (status: RunStatus): string => RUN_LABELS[status];
export const runIcon = (status: RunStatus): IconName => RUN_ICONS[status];

const REPORT_ICONS: Record<string, IconName> = {
  pulse: "pulse", loop: "loop", robot: "robot", ci: "ci", users: "users", drift: "diff", diff: "diff", report: "report",
};
/** The report's icon by name; an unknown or missing name shows the generic report icon. */
export const reportIcon = (name: string | undefined): IconName =>
  (name !== undefined && Object.hasOwn(REPORT_ICONS, name) ? REPORT_ICONS[name] : undefined) ?? "report";

const DIRECTION_ICONS: Record<Direction, IconName> = { up: "arrowUp", down: "arrowDown", flat: "arrowRight", new: "sparkle" };
export const directionIcon = (dir: Direction | undefined): IconName => DIRECTION_ICONS[dir ?? "flat"];
const DIRECTION_WORDS: Record<Direction, string> = { up: "Up", down: "Down", flat: "Unchanged", new: "New" };
export const directionWord = (dir: Direction | undefined): string => DIRECTION_WORDS[dir ?? "flat"];

/** "good", "bad" or "neutral", for a delta or a change line coloured by whether it is good news. */
export const goodness = (good: boolean | undefined): "good" | "bad" | "neutral" =>
  good === true ? "good" : good === false ? "bad" : "neutral";

/** DOM id of a report, or of an anchor inside it; the same in the app and in an HTML export. */
export const anchorId = (report: string, at?: string): string => (at === undefined ? `r-${report}` : `r-${report}--${at}`);

export interface Segment {
  text: string;
  link?: ReportLink;
}

/**
 * The target of an inline link whose `(` is at `open`, read as the core schema reads it: it runs to the balancing
 * `)`, stops at whitespace and may hold nested parentheses.
 */
function inlineTarget(value: string, open: number): { target?: string; end: number } {
  let depth = 0;
  for (let index = open + 1; index < value.length; index += 1) {
    const char = value[index]!;
    if (/\s/.test(char)) return { end: index };
    if (char === "(") depth += 1;
    else if (char === ")") {
      if (depth === 0) return index > open + 1 ? { target: value.slice(open + 1, index), end: index + 1 } : { end: index + 1 };
      depth -= 1;
    }
  }
  return { end: value.length };
}

function targetLink(target: string): ReportLink | undefined {
  if (target.startsWith("r:")) {
    const hash = target.indexOf("#");
    const to = target.slice(2, hash === -1 ? undefined : hash);
    return hash === -1 ? { to } : { to, at: target.slice(hash + 1) };
  }
  return /^https?:\/\//i.test(target) ? { url: target } : undefined;
}

/**
 * Report text split into plain runs and inline links: `[label](r:<item>)`, `[label](r:<item>#<anchor>)` or
 * `[label](https://…)`. A label holds no square brackets. Anything that is not a link stays as written.
 */
export function segments(value: string): Segment[] {
  const out: Segment[] = [];
  let plain = 0;
  const push = (text: string, link?: ReportLink) => {
    if (!text) return;
    const last = out.at(-1);
    if (!link && last && !last.link) last.text += text;
    else out.push(link ? { text, link } : { text });
  };
  let index = value.indexOf("[");
  while (index !== -1) {
    let close = index + 1;
    while (close < value.length && value[close] !== "]" && value[close] !== "[") close += 1;
    if (value[close] !== "]" || close === index + 1 || value[close + 1] !== "(") {
      index = value.indexOf("[", value[close] === "[" ? close : close + 1);
      continue;
    }
    const found = inlineTarget(value, close + 1);
    const link = found.target === undefined ? undefined : targetLink(found.target);
    if (link) {
      push(value.slice(plain, index));
      push(value.slice(index + 1, close), link);
      plain = found.end;
    }
    index = value.indexOf("[", found.end);
  }
  push(value.slice(plain));
  return out;
}

/** How the shared renderer behaves: live in the app, or static in an HTML export. */
export interface RenderContext {
  readonly mode: "app" | "export";
  /** The request's items, for titles of link targets and placeholders. */
  readonly items: readonly ReviewRequestItem[];
  /** App mode: follows a link to an item or anchor in place. `from` is the report the link sits in. */
  readonly navigate?: (link: ReportLink, from: string) => void;
}

const KEY = Symbol("diffpanel-report-render");
export const setRenderContext = (context: RenderContext): RenderContext => setContext(KEY, context);
export const getRenderContext = (): RenderContext => getContext<RenderContext>(KEY);

/** The link's address: an http or https URL, or the target's in-page anchor. An unsafe URL has none. */
export function linkHref(link: ReportLink): string | undefined {
  if (link.url !== undefined) return safeHref(link.url);
  if (link.to === undefined) return undefined;
  return `#${anchorId(link.to, link.at)}`;
}

/** The title of an item in the request, or its id when the request has no such item. */
export function itemTitle(items: readonly ReviewRequestItem[], id: string): string {
  return items.find((item) => item.id === id)?.title ?? id;
}

/** What a placeholder says about a block that does not render yet. */
export function placeholderLabel(block: PlaceholderBlock, items: readonly ReviewRequestItem[]): string {
  switch (block.type) {
    case "chart": return `Chart: ${block.title}`;
    case "table": return `Table: ${block.title}`;
    case "report": return `Report card: ${itemTitle(items, block.to)}`;
    case "decision": return `Decision: ${itemTitle(items, block.item)}`;
  }
}
