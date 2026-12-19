import type { ReviewDecisionItem } from "diffpanel";

// Pure helpers behind the evidence blocks. Everything here returns plain strings and numbers; the components render
// them as text, so nothing from a request is ever interpreted as HTML.

export type Evidence = NonNullable<ReviewDecisionItem["evidence"]>[number];
export type CodeEvidence = Extract<Evidence, { type: "code" }>;
export type DiffEvidence = Extract<Evidence, { type: "diff" }>;
export type IssuesEvidence = Extract<Evidence, { type: "issues" }>;

/** The most lines a diff block draws; the rest is counted and left to the linked source. */
export const MAX_DIFF_LINES = 400;

const LINE_BREAK = /\r\n|\r|\n/;

/** Only http and https links leave the page; anything else is shown without a link. */
export function safeHref(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/** Splits text into lines; a final line terminator ends the last line without starting another. */
export function splitLines(text: string): string[] {
  return text.replace(/(?:\r\n|\r|\n)$/, "").split(LINE_BREAK);
}

export interface CodeLine {
  number: number;
  text: string;
  focus: boolean;
}

/** The excerpt's lines numbered from `startLine`, each marked when it is one of the focus lines. */
export function codeLines(code: CodeEvidence): CodeLine[] {
  const focus = new Set(code.focusLines ?? []);
  return splitLines(code.excerpt).map((text, index) => {
    const number = code.startLine + index;
    return { number, text, focus: focus.has(number) };
  });
}

/** "L12" or "L12–L20". */
export function lineRange(code: Pick<CodeEvidence, "startLine" | "endLine">): string {
  return code.startLine === code.endLine ? `L${code.startLine}` : `L${code.startLine}–L${code.endLine}`;
}

/** A commit shortened for display; a ref that is not a hex hash is shown whole. */
export function shortCommit(commit: string): string {
  return /^[0-9a-f]{12,64}$/i.test(commit) ? commit.slice(0, 9) : commit;
}

const GITHUB_REPO = /^(?:https:\/\/github\.com\/)?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

export interface CodeLink {
  href: string;
  /** "GitHub" when the link goes to github.com, else "Source". */
  label: string;
}

/** The code's own URL, or a GitHub blob link built from an `owner/name` repo, the commit and the line range. */
export function codeLink(code: CodeEvidence): CodeLink | undefined {
  const own = safeHref(code.url);
  if (own) return { href: own, label: new URL(own).hostname === "github.com" ? "GitHub" : "Source" };
  const match = code.repo ? GITHUB_REPO.exec(code.repo.trim()) : null;
  if (!match) return undefined;
  const segments: string[] = [];
  for (const segment of code.path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!segments.length) return undefined;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  if (!segments.length) return undefined;
  try {
    const path = segments.map(encodeURIComponent).join("/");
    const lines = code.startLine === code.endLine ? `L${code.startLine}` : `L${code.startLine}-L${code.endLine}`;
    return { href: `https://github.com/${match[1]}/${match[2]}/blob/${encodeURIComponent(code.commit)}/${path}#${lines}`, label: "GitHub" };
  } catch {
    // A lone surrogate cannot be encoded; the excerpt still renders, without a link.
    return undefined;
  }
}

export type DiffLineKind = "add" | "remove" | "hunk" | "meta" | "context";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

export interface DiffView {
  lines: DiffLine[];
  additions: number;
  removals: number;
  /** Lines past MAX_DIFF_LINES that are not drawn. */
  hidden: number;
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const FILE_HEADER = /^(?:diff |index |new file|deleted file|similarity |dissimilarity |rename |copy |old mode|new mode|Index: |={5,}|Binary files )/;
const FORMAT_PATCH_FROM = /^From [0-9a-f]{40}(?:[0-9a-f]{24})? Mon Sep 17 00:00:00 2001$/;
const GIT_VERSION = /^\d+\.\d+\.(?:\d+|GIT)(?:[.-][\w.-]+)?(?: \([^)]*\))?$/;

function hasFileNames(lines: readonly string[], index: number, end: number): boolean {
  return index + 1 < end && !!lines[index]?.startsWith("--- ") && !!lines[index + 1]?.startsWith("+++ ");
}

/** A header-like pair can be edits only if the earlier hunk has room for both rows. */
function hunkContainsFileNames(lines: readonly string[], hunk: number, fileNames: number): boolean {
  const counts = HUNK.exec(lines[hunk]!);
  if (!counts) return false;
  let oldLeft = Number(counts[1] ?? 1);
  let newLeft = Number(counts[2] ?? 1);
  for (let index = hunk + 1; index < fileNames; index += 1) {
    const line = lines[index]!;
    if (line.startsWith("-")) oldLeft -= 1;
    else if (line.startsWith("+")) newLeft -= 1;
    else if (line.startsWith(" ")) {
      oldLeft -= 1;
      newLeft -= 1;
    } else if (!line.startsWith("\\ ")) return false;
  }
  return oldLeft > 0 && newLeft > 0;
}

/** Finds the start of one mail message's patch, including mode changes with no hunk. */
function mailBodyStart(lines: readonly string[], start: number, end: number): number {
  const hasFrom = FORMAT_PATCH_FROM.test(lines[start] ?? "");
  let fileNames: number | undefined;
  let hunk: number | undefined;
  for (let index = start + 1; index < end; index += 1) {
    const line = lines[index]!;
    if (line.startsWith("diff --git ")) return index;
    if (fileNames === undefined && hasFileNames(lines, index, end)) fileNames = index;
    if (!hasFrom && hunk === undefined && HUNK.test(line)) hunk = index;
  }
  if (fileNames === undefined) return hunk ?? end;
  // A Subject-only excerpt can quote a hunk header in its preamble.
  return hunk !== undefined && hunk < fileNames && hunkContainsFileNames(lines, hunk, fileNames) ? hunk : fileNames;
}

function readDiffBody(
  all: readonly string[], start: number, end: number, hasMailEnvelope: boolean,
  emit: (kind: DiffLineKind, text: string) => void,
): void {
  let firstHunk = start;
  while (firstHunk < end && !all[firstHunk]!.startsWith("@@")) firstHunk += 1;
  let last = end - 1;
  while (last >= start && all[last] === "") last -= 1;
  // Require a version footer for raw excerpts. A lone "--" can still be a deletion after a short hunk.
  const signed = (hasMailEnvelope || firstHunk < end) && last > start
    && /^-- ?$/.test(all[last - 1]!) && GIT_VERSION.test(all[last]!);
  const bodyEnd = signed ? last - 1 : end;

  // Lines left in the current hunk: null outside a hunk, Infinity when the header gave no counts.
  let oldLeft: number | null = null;
  let newLeft: number | null = null;
  let afterOldHeader = false;
  const inHunk = () => oldLeft !== null && newLeft !== null && (oldLeft > 0 || newLeft > 0);
  const classify = (text: string, index: number): DiffLineKind => {
    const afterOld = afterOldHeader;
    afterOldHeader = false;
    if (text.startsWith("@@")) {
      const counts = HUNK.exec(text);
      oldLeft = counts ? Number(counts[1] ?? 1) : Infinity;
      newLeft = counts ? Number(counts[2] ?? 1) : Infinity;
      return "hunk";
    }
    if (!inHunk()) {
      if (hasFileNames(all, index, bodyEnd)) {
        afterOldHeader = true;
        return "meta";
      }
      if (text.startsWith("+++ ") && afterOld) return "meta";
      if ((firstHunk < end && index < firstHunk) || FILE_HEADER.test(text) || text.startsWith("\\")) return "meta";
    } else if (text.startsWith("diff ")) {
      oldLeft = newLeft = null;
      return "meta";
    }
    if (text.startsWith("+")) {
      if (newLeft !== null) newLeft -= 1;
      return "add";
    }
    if (text.startsWith("-")) {
      if (oldLeft !== null) oldLeft -= 1;
      return "remove";
    }
    if (text.startsWith("\\")) return "meta";
    if (oldLeft !== null) oldLeft -= 1;
    if (newLeft !== null) newLeft -= 1;
    return "context";
  };
  for (let index = start; index < bodyEnd; index += 1) {
    const text = all[index]!;
    // Git also emits this exact separator for a custom signature made solely of blank lines.
    if (hasMailEnvelope && text === "-- " && !inHunk()) break;
    emit(classify(text, index), text);
  }
}

/**
 * Counts every added and removed line, storing only the rows drawn. Hunk sizes distinguish file headers from edits,
 * and signed format-patch mail contributes only the patch itself, including when it contains no hunks.
 */
export function diffView(patch: string, limit = MAX_DIFF_LINES): DiffView {
  // Patches split on line feeds only: a carriage return inside a line is content.
  const all = patch.replace(/\r?\n$/, "").split(/\r?\n/);
  const mail = FORMAT_PATCH_FROM.test(all[0] ?? "") || !!all[0]?.startsWith("Subject:");
  const lines: DiffLine[] = [];
  let additions = 0;
  let removals = 0;
  let hidden = 0;
  const emit = (kind: DiffLineKind, text: string) => {
    if (kind === "add") additions += 1;
    if (kind === "remove") removals += 1;
    if (lines.length < limit) lines.push({ kind, text });
    else hidden += 1;
  };
  let start = 0;
  for (let end = 1; end <= all.length; end += 1) {
    if (end < all.length && (!mail || !FORMAT_PATCH_FROM.test(all[end]!))) continue;
    const body = mail ? mailBodyStart(all, start, end) : start;
    readDiffBody(all, body, end, FORMAT_PATCH_FROM.test(all[start]!), emit);
    start = end;
  }
  return { lines, additions, removals, hidden };
}

export type Tone = "neutral" | "muted" | "danger";

/** Mermaid's arrow heads: `->>` filled, `->` none, `-)` open (async), `-x` cross, `<<->>` filled at both ends. */
export type ArrowHead = "filled" | "none" | "open" | "cross" | "both";

export interface SequenceParticipant {
  id: string;
  label: string;
}

export type SequenceRow =
  | { kind: "message"; from: number; to: number; text: string; tone: Tone; dashed: boolean; head: ArrowHead }
  | { kind: "note"; from: number; to: number; text: string; placement: "over" | "left of" | "right of" }
  /** The start of a block (`alt`, `else`, `loop`, …) with its label, or its `end`. */
  | { kind: "section"; text: string; end: boolean };

export interface SequenceDiagram {
  title?: string;
  /** The author's `accTitle` and `accDescr`, for readers who cannot see the drawing. */
  accessibleTitle?: string;
  description?: string;
  participants: SequenceParticipant[];
  rows: SequenceRow[];
}

const MAX_DIAGRAM_LENGTH = 20_000;
const MAX_STATEMENT_LENGTH = 1_000;
const MAX_PARTICIPANTS = 12;
const MAX_ROWS = 200;
// Longest operators first, so `-->>` is not read as `-->` followed by `>`.
const ARROWS = ["<<-->>", "<<->>", "-->>", "->>", "--x", "-x", "--)", "-)", "-->", "->"] as const;
const PARTICIPANT = /^(?:participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/i;
const NOTE = /^note\s+(left of|right of|over)\s+([^:]+?)\s*:\s*(.*)$/i;
/** Blocks drawn as a labelled divider; `rect` and `box` only colour or group, so they draw nothing. */
const SECTION = /^(loop|alt|else|opt|par_over|par|and|critical|option|break)(?=\s|$)\s*(.*)$/i;
const SILENT_BLOCK = /^(?:rect|box)(?=\s|$)/i;
const IGNORED = /^(?:autonumber|activate|deactivate|links?|properties|details)(?=\s|$)/i;
/** An id may hold hyphens but no arrow characters, colons, commas, central-connection parentheses or configuration. */
const ID = /^[^<>:,;{}@()\s](?:[^<>:,;{}@()]*[^<>:,;{}@()\s])?$/;

interface Message {
  from: string;
  to: string;
  text: string;
  arrow: (typeof ARROWS)[number];
}

/**
 * Finds the message's operator. Hyphens may appear inside ids, so every operator position is tried and the reading
 * whose sender and receiver are both valid ids wins. A non-cross operator is preferred over a `-x` that may be part
 * of an id such as `svc-xray`.
 */
function readMessage(line: string, participants: ReadonlyMap<string, number>): Message | null {
  const colon = line.indexOf(":");
  if (colon < 0) return null;
  const head = line.slice(0, colon);
  const text = line.slice(colon + 1).trim();
  let best: Message | null = null;
  let bestRank = -1;
  for (let at = 1; at < head.length; at += 1) {
    const arrow = ARROWS.find((candidate) => head.startsWith(candidate, at));
    if (!arrow) continue;
    const from = head.slice(0, at).trim();
    const to = head.slice(at + arrow.length).trim().replace(/^[+-]\s*/, "");
    if (!ID.test(from) || !ID.test(to)) continue;
    // Prefer non-cross arrows, then known participants for a cross, then the longest and earliest operator.
    const priority = !arrow.endsWith("x") ? 20 : participants.has(from) && participants.has(to) ? 10 : 0;
    const rank = priority + arrow.length;
    if (rank > bestRank) {
      best = { from, to, text, arrow };
      bestRank = rank;
    }
    // A dashed cross is one operator, even when the sender with an extra hyphen is a known id.
    if (arrow === "--x") at += 1;
  }
  return best;
}

function headOf(arrow: Message["arrow"]): ArrowHead {
  if (arrow.startsWith("<<")) return "both";
  if (arrow.endsWith("x")) return "cross";
  if (arrow.endsWith(")")) return "open";
  if (arrow.endsWith(">>")) return "filled";
  return "none";
}

/**
 * Reads the subset of Mermaid's sequence syntax agents write: participants (with `as` labels), messages, notes and
 * blocks. Cross arrows (`-x`) are failures and draw in the danger tone; dashed arrows are replies and draw muted.
 * Notes are the diagram's refs and draw as small labels over their participants. Blocks such as `alt` and `loop`
 * draw as labelled dividers so branches stay apart. Returns null when the source is not a sequence diagram this
 * reader can draw; the caller then shows the source as text.
 */
export function parseSequence(source: string): SequenceDiagram | null {
  if (source.length > MAX_DIAGRAM_LENGTH) return null;
  // A semicolon separates statements, like a line break, except in a `%%` comment line or ending an entity code
  // such as `#59;`.
  const lines = splitLines(source)
    .filter((line) => !line.trimStart().startsWith("%%"))
    .flatMap((line) => line.split(/(?<!#\w+);/))
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines[0]?.toLowerCase() !== "sequencediagram") return null;
  const participants: SequenceParticipant[] = [];
  const indexesById = new Map<string, number>();
  const rows: SequenceRow[] = [];
  const blocks: boolean[] = [];
  let title: string | undefined;
  let accessibleTitle: string | undefined;
  let description: string | undefined;
  const at = (id: string): number => {
    const found = indexesById.get(id);
    if (found !== undefined) return found;
    if (participants.length >= MAX_PARTICIPANTS) return -1;
    const index = participants.length;
    indexesById.set(id, index);
    participants.push({ id, label: id });
    return index;
  };
  for (const line of lines.slice(1)) {
    if (line.length > MAX_STATEMENT_LENGTH || rows.length > MAX_ROWS) return null;
    const titled = /^title\s*:?\s+(.+)$/i.exec(line);
    if (titled) {
      title = titled[1];
      continue;
    }
    const accessible = /^(accTitle|accDescr)\s*:\s*(.+)$/i.exec(line);
    if (accessible) {
      if (accessible[1]!.toLowerCase() === "acctitle") accessibleTitle = accessible[2];
      else description = accessible[2];
      continue;
    }
    const participant = PARTICIPANT.exec(line);
    if (participant) {
      if (!ID.test(participant[1]!)) return null;
      const index = at(participant[1]!);
      if (index < 0) return null;
      if (participant[2]) participants[index]!.label = participant[2];
      continue;
    }
    const note = NOTE.exec(line);
    if (note) {
      const ids = note[2]!.split(",").map((id) => id.trim());
      if (ids.length === 0 || !ids.every((id) => ID.test(id))) return null;
      const indexes = ids.map(at);
      if (indexes.includes(-1)) return null;
      const side = note[1]!.toLowerCase();
      const placement = side === "left of" || side === "right of" ? side : "over";
      rows.push({ kind: "note", from: Math.min(...indexes), to: Math.max(...indexes), text: note[3]!, placement });
      continue;
    }
    const section = SECTION.exec(line);
    if (section) {
      const keyword = section[1]!.toLowerCase();
      // `else`, `and` and `option` continue the open block; the others open one.
      if (!["else", "and", "option"].includes(keyword)) blocks.push(true);
      rows.push({ kind: "section", text: section[2] ? `${keyword}: ${section[2]}` : keyword, end: false });
      continue;
    }
    if (SILENT_BLOCK.test(line)) {
      blocks.push(false);
      continue;
    }
    const message = readMessage(line, indexesById);
    if (message) {
      const head = headOf(message.arrow);
      const dashed = message.arrow.includes("--");
      const from = at(message.from);
      const to = at(message.to);
      if (from < 0 || to < 0) return null;
      rows.push({
        kind: "message", from, to, text: message.text,
        tone: head === "cross" ? "danger" : dashed ? "muted" : "neutral", dashed, head,
      });
      continue;
    }
    if (/^end$/i.test(line)) {
      if (blocks.pop()) rows.push({ kind: "section", text: "end", end: true });
      continue;
    }
    if (IGNORED.test(line)) continue;
    return null;
  }
  if (participants.length === 0 || rows.length > MAX_ROWS) return null;
  return { title, accessibleTitle, description, participants, rows };
}

/** One line per row, for readers who cannot see the drawing. */
export function sequenceTranscript(diagram: SequenceDiagram): string[] {
  const name = (index: number) => diagram.participants[index]!.label;
  const rows = diagram.rows.map((row) => {
    if (row.kind === "section") return row.end ? "End of block" : row.text;
    if (row.kind === "note") {
      const target = row.from === row.to ? name(row.from) : `${name(row.from)} to ${name(row.to)}`;
      return `Note ${row.placement} ${target}: ${row.text}`;
    }
    if (row.head === "both") return `${name(row.from)} and ${name(row.to)} exchange: ${row.text}`;
    const to = row.from === row.to ? "itself" : name(row.to);
    const kind = row.head === "cross" ? " (failed)" : row.dashed ? " (reply)" : row.head === "open" ? " (async)" : "";
    return `${name(row.from)} to ${to}${kind}: ${row.text}`;
  });
  return diagram.description ? [diagram.description, ...rows] : rows;
}

/** A tone for an issue state chip, from the words Linear's workflow states use. */
export function stateTone(state: string): "ok" | "info" | "warn" | "danger" | "" {
  const value = state.toLowerCase();
  if (/\bnot\b|\bincomplete\b/.test(value)) return "";
  if (/\b(?:done|completed?|merged|shipped)\b/.test(value)) return "ok";
  if (/\b(?:cancell?ed|duplicate|won'?t)\b/.test(value)) return "danger";
  if (/\b(?:blocked|on hold|hold|stuck)\b/.test(value)) return "warn";
  if (/\b(?:in progress|progress|in review|review|started)\b/.test(value)) return "info";
  return "";
}
