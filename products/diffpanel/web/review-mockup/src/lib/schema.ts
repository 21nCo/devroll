// Proposed contract for Diffpanel decision reviews (design mockup, Dx item 725).
// An agent publishes a ReviewRequest; the owner decides in Diffpanel; the agent waits for DecisionEvents over MCP
// and reads ReviewDecisions. The request snapshot plus the decisions is the record.

export type Tone = "danger" | "warn" | "info" | "ok" | "neutral";

/** The fixed kinds an action maps to. Labels are the agent's; kinds keep outcomes machine-readable. */
export type ActionKind = "accept" | "reject" | "later" | "custom";

export interface Action {
  id: string;
  kind: ActionKind;
  label: string;
  /** What happens if the owner picks it, in one sentence. Shown under the buttons. */
  outcome: string;
}

/** The state an item was written against. Diffpanel re-reads it on open and before submit. */
export type Basis =
  | { kind: "git"; repo: string; ref: string; commit: string; checkedAt: string }
  | { kind: "linear"; issue: string; updatedAt: string };

export interface SequenceDiagram {
  kind: "sequence";
  title: string;
  note?: string;
  participants: { id: string; label: string }[];
  messages: { from: string; to: string; text: string; tone?: Tone; ref?: string }[];
}

export interface LinearIssue {
  key: string;
  title: string;
  state: string;
  team?: string;
  project?: string | null;
  parent?: string | null;
  updatedAt?: string;
  url: string;
  role?: "related" | "feature";
}

export interface Origin {
  kind: "orca-item" | "linear-issue" | "github-pr" | "url";
  label: string;
  title?: string;
  url?: string;
}

export type Evidence =
  | { type: "code"; label: string; url: string; repo: string; commit: string; path: string; startLine: number; focus: [number, number]; lines: string[] }
  | { type: "diff"; label: string; url: string; repo?: string; path: string; note?: string; patch: string }
  | { type: "link"; label: string; url: string; note?: string }
  | { type: "diagram"; label: string; diagram: SequenceDiagram }
  | { type: "issues"; label: string; issues: LinearIssue[] };

export interface Move {
  issues: number;
  topLevel: number;
  to: string;
  toKind: string;
  release: string;
  from: string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Reports (diffpanel.report/1). Generic: any agent or tool can build one from these blocks. Nothing here knows about
// a particular routine. A review carries report items next to decision items; a review with `bundle` is a set of
// linked reports; a review with one report and no bundle is a standalone report.

/**
 * A link inside Diffpanel or out of it. `to` is an item id in the same review (a report or a decision); `at` is an
 * anchor inside that report (a section id, a table row id or a list line id). `url` leaves Diffpanel.
 * In the app a link is a deep link (`#/<review>/r/<to>/a/<at>`); in an HTML export it is an in-page anchor
 * (`#r-<to>--<at>`), so links between reports of a bundle keep working offline.
 */
export interface Link {
  to?: string;
  at?: string;
  url?: string;
}

/** A headline number: the value, and how it moved since the previous run. */
export interface Stat {
  label: string;
  value: string;
  /** `good` says whether the move is good news; leave it out when it is neither. */
  delta?: { text: string; dir: "up" | "down" | "flat"; good?: boolean };
  note?: string;
  tone?: Tone;
  link?: Link;
}

export interface ListItem {
  /** Needed for deep links and for "Ask for a decision" on attention lines. */
  id?: string;
  /** Plain text; `[label](link)` makes an inline link (see Link and text blocks). */
  text: string;
  dir?: "up" | "down" | "flat" | "new";
  good?: boolean;
  tone?: Tone;
  link?: Link;
}

export type RunStatus = "success" | "partial" | "failed" | "held";

export type ChartBlock =
  | { type: "chart"; kind: "bar"; id?: string; title: string; unit?: string; note?: string; series: { label: string; value: number; prev?: number; tone?: Tone; link?: Link }[] }
  | { type: "chart"; kind: "line"; id?: string; title: string; note?: string; x: string[]; series: { label: string; values: number[]; tone?: Tone }[] }
  | { type: "chart"; kind: "stacked"; id?: string; title: string; note?: string; categories: string[]; series: { label: string; values: number[]; tone?: Tone }[] }
  | { type: "chart"; kind: "timeline"; id?: string; title: string; note?: string; day?: string; from: string; to: string; rows: { label: string; time: string; status: RunStatus; link?: Link }[] }
  | { type: "chart"; kind: "graph"; id?: string; title: string; note?: string; nodes: { id: string; label: string; sub?: string; tone?: Tone; link?: Link }[]; edges: { from: string; to: string }[] };

export interface TableBlock {
  type: "table";
  id?: string;
  title: string;
  /** `sort` makes a column sortable: rows sort by `row.sort[i]` when given, else by the cell text. */
  columns: { label: string; align?: "right"; sort?: "text" | "number" }[];
  rows: { id?: string; cells: string[]; sort?: (number | null)[]; tone?: Tone; link?: Link }[];
  /** Shows a filter box over the rows. */
  filter?: boolean;
  note?: string;
}

export type Block =
  | { type: "text"; id?: string; text: string }
  | { type: "stats"; id?: string; items: Stat[] }
  | { type: "list"; id?: string; title?: string; style: "bullets" | "changes" | "attention"; items: ListItem[]; empty?: string }
  | ChartBlock
  | TableBlock
  | { type: "checklist"; id?: string; title: string; items: { text: string; done: boolean; note?: string; link?: Link }[] }
  | { type: "section"; id: string; title: string; collapsed?: boolean; note?: string; blocks: Block[] }
  | { type: "columns"; id?: string; blocks: Block[] }
  /** A card for another report in the same review: its glance, opening it in place. */
  | { type: "report"; to: string; note?: string }
  /** A decision item of the same review, decided right here. */
  | { type: "decision"; item: string }
  | Evidence;

/** The body of a report item. */
export interface Report {
  /** What produced it: a routine, a tool, an agent. Shown under the title. */
  source: string;
  icon?: string;
  /** This run: when, how it went, and the previous run it compares with. */
  run?: { at: string; status: RunStatus; note?: string; previous?: string };
  /** In a bundle: the report this one sits under. Breadcrumbs follow it. */
  parent?: string;
  /** The number shown on its card and list row; defaults to the first stat of the first stats block. */
  glance?: Stat;
  blocks: Block[];
}

/** A review whose reports form one set (a weekly bundle). The main report is the entry point. */
export interface Bundle {
  title: string;
  main: string;
  period?: string;
}

export interface ReviewItem {
  id: string;
  /** "decision" (the default) needs one of its actions; "report" is read-only and has no actions. */
  type?: "decision" | "report";
  report?: Report;
  /** For a decision raised by a report in the same review: that report's item id (orders the list). */
  fromReport?: string;
  group?: string;
  kind?: string;
  title: string;
  summary: string;
  proposal?: string;
  badges?: { label: string; tone: Tone }[];
  meta?: string[];
  evidence: Evidence[];
  related?: { label: string; url: string }[];
  relatedNote?: string;
  links?: { item: string; label: string }[];
  milestones?: string[];
  move?: Move;
  /** Two to five actions, picked by the agent. Empty on a report item. */
  actions: Action[];
  /** The id of the recommended action (empty on a report item). */
  recommended: string;
  recommendationReason?: string;
  /** A comment box is always shown; requiredFor lists actions that need one. */
  comment?: { prompt?: string; requiredFor?: string[] };
  basis: Basis[];
}

export interface Release {
  id: string;
  title: string;
  done: string;
  forecast: string | null;
  forecastSource: string;
}

export interface GraphVisual {
  id: string;
  type: "graph";
  title: string;
  lanes: string[];
  externals: { id: string; label: string; title: string; project?: string | null; url: string }[];
  edges: { from: string; to: string; via: string }[];
}

export interface StaleInfo {
  writtenAgainst: Extract<Basis, { kind: "git" }>;
  now: { commit: string; seenAt: string };
  changes: { path: string; status: string; additions: number; deletions: number; by: string }[];
  summary: string;
}

export interface ReviewRequest {
  schema: "diffpanel.review/1";
  reviewId: string;
  /** The agent bumps it when it resends the review; decisions name the revision they answer. */
  revision: number;
  title: string;
  ask: string;
  /** Who sent it: any agent in any harness or editor. Shown once, in the header. */
  requestedBy: { agent: string };
  /**
   * Where the ask lives, if anywhere: an Orca item, a Linear issue, a GitHub PR, any URL.
   * Diffpanel only links to it and never writes there; the agent posts the summary itself.
   */
  origin?: Origin;
  createdAt: string;
  context?: { label: string; text: string }[];
  groups?: { id: string; title: string; summary?: string }[];
  items: ReviewItem[];
  releases?: Release[];
  visuals?: (GraphVisual | { id: string; type: "timeline"; title: string })[];
  /** Present when the report items form one linked set. */
  bundle?: Bundle;
  /** Mockup only: replays a real past state so the stale view can be shown. */
  stale?: Record<string, StaleInfo>;
}

export interface Decision {
  itemId: string;
  actionId: string;
  kind: ActionKind;
  label: string;
  outcome: string;
  comment?: string;
  decidedAt: string;
  via: "item" | "accept-rest";
  /** "stale" when the owner decided anyway while the item's basis had moved. */
  basis: "current" | "stale";
}

export interface ReviewDecisions {
  schema: "diffpanel.decisions/1";
  reviewId: string;
  revision: number;
  /** sha256 of the request as published: ties the decisions to exactly what was shown. */
  snapshot: string;
  state: "open" | "submitted";
  submittedAt?: string;
  decisions: Decision[];
  /** Undecided decision items only. Report items are never open. */
  open: string[];
  stale: string[];
  /** Report items: whether the owner opened, acknowledged or asked for a decision on any line. Optional receipts. */
  reports?: ReportReceipt[];
  /** The one line the agent posts where the ask lives (origin) once the owner submits. */
  summary: string;
}

export interface ReportReceipt {
  itemId: string;
  readAt?: string;
  acknowledgedAt?: string;
  /** Attention lines the owner wants a decision on; the agent adds them as decision items in the next revision. */
  decisionAsked: { line: string; text: string; comment?: string; at: string }[];
}

/**
 * What Diffpanel's local host tells the page about this machine (`diffpanel.host/1`). The host is the `diffpanel`
 * CLI (`diffpanel serve`) or the VS Code / Cursor extension; the page never probes the machine itself. Not part of a
 * review: it stays on this machine and never goes to the agent.
 */
export interface HostInfo {
  kind: "cli" | "extension";
  /** In the extension: the editor the page is running inside, so "Open here" needs no link. */
  currentEditor?: EditorId;
  /** When the host last looked for editors (on start, and on Rescan in Settings). */
  scannedAt: string;
  /** Editors found on this machine, in the order found. Empty when none were found. */
  editors: DetectedEditor[];
}

export type EditorId = "vscode" | "cursor" | "windsurf" | "zed" | "sublime" | "idea";

export interface DetectedEditor {
  id: EditorId;
  name: string;
  /** How the host found it: its command-line tool on PATH, or its app bundle (macOS). */
  found: { via: "cli"; command: string } | { via: "app"; bundle: string };
}
