import { inlineReportSegments, type Report, type ReportBlock, type ReportLink, type ReportReceipt, type ReviewDecision, type ReviewReportItem, type ReviewRequestItem } from "diffpanel";
import { getContext, setContext } from "svelte";
import { safeHref } from "../evidence/model";
import type { ReportChange } from "../lib/api";
import { reviewPath } from "../lib/route";
import type { DecisionControls } from "../review/model";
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

/** Blocks that can fall back to a placeholder when this renderer cannot show them. */
export const PLACEHOLDER_BLOCKS = ["report", "decision"] as const;
export type PlaceholderBlock = Extract<ReportBlock, { type: (typeof PLACEHOLDER_BLOCKS)[number] }>;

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

/** Half of a surrogate pair on its own, which UTF-8 can only write as U+FFFD. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Every UTF-16 unit a saved HTML file reads back as another: NUL, a carriage return and a lone surrogate. */
export const HTML_LOSSY = new RegExp(`[\\0\\r]|${LONE_SURROGATE.source}`, "g");

/** The four hex digits of a UTF-16 unit. */
export const unitHex = (unit: string): string => unit.charCodeAt(0).toString(16).padStart(4, "0");

/**
 * One part of a DOM id. The result never holds "--" and never starts or ends with "-", so it cannot blur the join, and
 * what HTML cannot carry is escaped: a carriage return as "~2", a NUL or a lone surrogate as "~3" and its hex digits.
 */
const idPart = (id: string): string =>
  id.replaceAll("~", "~0")
    .replace(HTML_LOSSY, (unit) => (unit === "\r" ? "~2" : `~3${unitHex(unit)}`))
    .replace(/^-|-$|-(?=-)|(?<=-)-/g, "~1");

/** DOM id of a report or decision, or of an anchor inside a report; the same in the app and in an HTML export. */
export const anchorId = (report: string, at?: string): string => (at === undefined ? `r-${idPart(report)}` : `r-${idPart(report)}--${idPart(at)}`);

/** Report text split into plain runs and inline links, read exactly as the schema validates it. */
export const segments = inlineReportSegments;

export interface ReceiptControls {
  receipt: ReportReceipt | undefined;
  locked: boolean;
  busy: boolean;
  onchange: (change: ReportChange) => void;
}

/** How the shared renderer behaves: live in the app, or static in an HTML export. */
export interface RenderContext {
  readonly mode: "app" | "export";
  /** The request's items, for titles of link targets and placeholders. */
  readonly items: readonly ReviewRequestItem[];
  /** The live review's ID for shareable links. Static rendering uses document anchors. */
  readonly reviewId?: string;
  /** Why the report opens with values for its bars: the bar layout took too long to load, or could not be loaded. */
  readonly barLayoutMissing?: "late" | "failed";
  /** App mode: follows a link to an item or anchor in place. `from` is the report the link sits in. */
  readonly navigate?: (link: ReportLink, from: string) => void;
  /** App mode: the selected report's receipt and its available actions. */
  readonly receiptControls?: ReceiptControls;
  /** App mode: reads and updates the same item decision shown in the list. */
  readonly decisionControls?: (itemId: string) => DecisionControls;
  /** Export mode: whether the file holds an item. A link to any other item stays plain text, as there is nothing to open. */
  readonly includes?: (itemId: string) => boolean;
  /** Export mode: the decisions at export time, shown by the decision blocks. */
  readonly decisions?: ReadonlyMap<string, ReviewDecision>;
  /** Export mode: the items whose evidence was stale at export time. */
  readonly stale?: ReadonlySet<string>;
}

const KEY = Symbol("diffpanel-report-render");
export const setRenderContext = (context: RenderContext): RenderContext => setContext(KEY, context);
export const getRenderContext = (): RenderContext => getContext<RenderContext>(KEY);

/** The link's address in a live review or a static report document. */
export function linkHref(link: ReportLink, reviewId?: string, includes?: (itemId: string) => boolean): string | undefined {
  if (link.url !== undefined) return safeHref(link.url);
  if (link.to === undefined || includes?.(link.to) === false) return undefined;
  if (reviewId !== undefined) return reviewPath(reviewId, { itemId: link.to, anchor: link.at });
  return fragment(anchorId(link.to, link.at));
}

/** An in-page link to a DOM id. The id is URL-encoded, so an ID with a space, a "#" or a "%" still reads back as itself. */
export const fragment = (domId: string): string => `#${encodeURIComponent(domId.replace(LONE_SURROGATE, "\ufffd"))}`;

/** Whether a link has an address in this context: not a link into an item an export leaves out, or to an unsafe URL. */
export const opens = (context: RenderContext, link: ReportLink | undefined): boolean =>
  link !== undefined && linkHref(link, context.reviewId, context.includes) !== undefined;

/** Sent (bubbling) to an anchor just before it is revealed, so a block can first show what it hides, such as a filtered row. */
export const REVEAL_EVENT = "diffpanel:reveal";

/**
 * Brings an anchor inside `root` into view: lets its block show it, opens every folded section that holds it, scrolls
 * to it and moves focus there. Returns false when `root` has no such anchor.
 */
export function revealAnchor(root: ParentNode, report: string, at: string): boolean {
  const target = [...root.querySelectorAll<HTMLElement>("[id]")].find((element) => element.id === anchorId(report, at));
  if (!target) return false;
  target.dispatchEvent(new Event(REVEAL_EVENT, { bubbles: true }));
  for (let parent: HTMLElement | null = target; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.scrollIntoView?.({ block: "start" });
  target.focus({ preventScroll: true });
  return true;
}

/** The title of an item in the request, or its id when the request has no such item. */
export function itemTitle(items: readonly ReviewRequestItem[], id: string): string {
  return items.find((item) => item.id === id)?.title ?? id;
}

/** What a placeholder says about a block that does not render yet. */
export function placeholderLabel(block: PlaceholderBlock, items: readonly ReviewRequestItem[]): string {
  switch (block.type) {
    case "report": return `Report card: ${itemTitle(items, block.to)}`;
    case "decision": return `Decision: ${itemTitle(items, block.item)}`;
  }
}
