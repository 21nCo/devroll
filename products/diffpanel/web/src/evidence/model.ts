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

/** Reads the owner/name form also accepted in GitHub source links. */
export function githubRepository(repo: string | undefined): string | undefined {
  const match = GITHUB_REPO.exec(repo?.trim() ?? "");
  return match ? `${match[1]}/${match[2]}` : undefined;
}

export interface CodeLink {
  href: string;
  /** "GitHub" when the link goes to github.com, else "Source". */
  label: string;
}

/** The code's own URL, or a GitHub blob link built from an `owner/name` repo, the commit and the line range. */
export function codeLink(code: CodeEvidence): CodeLink | undefined {
  const own = safeHref(code.url);
  if (own) return { href: own, label: new URL(own).hostname === "github.com" ? "GitHub" : "Source" };
  const repo = githubRepository(code.repo);
  if (!repo) return undefined;
  try {
    const path = code.path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
    const lines = code.startLine === code.endLine ? `L${code.startLine}` : `L${code.startLine}-L${code.endLine}`;
    return { href: `https://github.com/${repo}/blob/${encodeURIComponent(code.commit)}/${path}#${lines}`, label: "GitHub" };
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
  /** First hunk in the requested file, or line one when the patch does not identify it. */
  openLine: number;
  additions: number;
  removals: number;
  /** Lines past MAX_DIFF_LINES that are not drawn. */
  hidden: number;
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const FILE_HEADER = /^(?:diff |index |new file|deleted file|similarity |dissimilarity |rename |copy |old mode|new mode|Index: |={5,}|Binary files )/;

/** The initial dot segment is common in evidence paths from command output. */
export function relativeEvidencePath(path: string): string {
  return path.replace(/^(?:\.\/)+/, "");
}

const GIT_PATH_ESCAPES: Record<string, number> = {
  '"': 34, "\\": 92, a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13,
};

const GIT_CROSS_PATH_PREFIX_PAIRS = [
  ["o/", "w/"], ["w/", "o/"], ["1/", "2/"], ["2/", "1/"],
] as const;
const GIT_PREFIX_PAIRS = [
  ...GIT_CROSS_PATH_PREFIX_PAIRS,
  ["i/", "w/"], ["w/", "i/"], ["c/", "i/"], ["i/", "c/"], ["c/", "w/"], ["w/", "c/"],
] as const;

function decodePatchPath(path: string): string | null {
  if (!path.startsWith('"')) return path;
  if (!path.endsWith('"')) return null;
  // Git quotes unusual bytes using C escapes, including the individual UTF-8 bytes of a Unicode filename.
  const quoted = path.slice(1, -1);
  const encode = new TextEncoder();
  const bytes: number[] = [];
  let offset = 0;
  for (const match of quoted.matchAll(/\\([0-3][0-7]{2}|[^])/g)) {
    const escape = match[1]!;
    const byte = escape.length === 3 ? Number.parseInt(escape, 8) : GIT_PATH_ESCAPES[escape];
    if (byte === undefined) return null;
    for (const value of encode.encode(quoted.slice(offset, match.index))) bytes.push(value);
    bytes.push(byte);
    offset = match.index + match[0].length;
  }
  for (const value of encode.encode(quoted.slice(offset))) bytes.push(value);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
}

interface PatchPaths {
  path: string;
  literal?: string;
}

function patchPaths(oldHeader: string, newHeader: string, gitPaths: string | undefined): PatchPaths | null {
  const [oldName = "", oldLabel] = oldHeader.slice(4).split("\t", 2);
  const [newName = "", newLabel] = newHeader.slice(4).split("\t", 2);
  const oldPath = decodePatchPath(oldName);
  const newPath = decodePatchPath(newName);
  if (oldPath === null || newPath === null) return null;
  const added = oldPath === "/dev/null";
  const deleted = newPath === "/dev/null";
  const path = deleted ? oldPath : newPath;
  const name = deleted ? oldName : newName;
  // Git repeats the surviving filename on both sides of the diff header.
  if ((added || deleted) && gitPaths === `${name} ${name}`) return { path };
  // Plain unified diffs can append labels to literal paths. Git uses a bare tab after paths with spaces.
  const labeled = Boolean(oldLabel || newLabel);
  const standard = (added || oldPath.startsWith("a/")) && (deleted || newPath.startsWith("b/"));
  // A labeled header can also name a literal a/ or b/ directory. Prefer a definite match elsewhere in the patch.
  if (standard) return { path: path.slice(2), literal: labeled && gitPaths === undefined ? path : undefined };
  if (labeled) return { path };
  if (added || deleted) {
    const quote = name.startsWith('"') ? '"' : "";
    const tail = name.slice(quote.length + 2);
    const prefixed = GIT_PREFIX_PAIRS.some(([oldPrefix, newPrefix]) =>
      path.startsWith(deleted ? oldPrefix : newPrefix) &&
      gitPaths === `${quote}${oldPrefix}${tail} ${quote}${newPrefix}${tail}`);
    return { path: prefixed ? path.slice(2) : path };
  }
  // Index, worktree and commit comparisons use the same filename unless rename or copy metadata names it.
  const pairs = oldPath.slice(2) === newPath.slice(2) ? GIT_PREFIX_PAIRS : GIT_CROSS_PATH_PREFIX_PAIRS;
  const prefixed = pairs.some(([oldPrefix, newPrefix]) =>
    oldPath.startsWith(oldPrefix) && newPath.startsWith(newPrefix));
  return { path: prefixed ? newPath.slice(2) : newPath };
}

/**
 * Classifies each line of a unified patch and counts added and removed lines over the whole patch. A hunk ends once
 * its header's old and new line counts are used up, so the next file's `---` and `+++` lines read as headers even
 * without a `diff` line between files. A hunk header without counts keeps the hunk open until the next header. Lines
 * before the first hunk are preamble and never count; after it, a `+` or `-` line outside a hunk still counts, so a
 * hunk whose counts are too small loses nothing. Outside a hunk, `---` is a header only when a `+++` line follows it.
 */
export function diffView(patch: string, limit = MAX_DIFF_LINES, path?: string): DiffView {
  // Patches split on line feeds only: a carriage return inside a line is content.
  const all = patch.replace(/\r?\n$/, "").split(/\r?\n/);
  const firstHunk = all.findIndex((text) => text.startsWith("@@"));
  let openLine: number | null = null;
  let literalLine: number | null = null;
  let firstLine: number | null = null;
  let fileCount = 0;
  let hasFileHeader = false;
  let awaitingHeader = false;
  let gitPaths: string | undefined;
  let movedTo: string | null = null;
  const targetPath = path === undefined ? undefined : relativeEvidencePath(path);
  let fileMatch: "path" | "literal" | null = null;
  let additions = 0;
  let removals = 0;
  // Lines left in the current hunk: null outside a hunk, Infinity when the header gave no counts.
  let oldLeft: number | null = null;
  let newLeft: number | null = null;
  let afterOldHeader = false;
  const inHunk = () => oldLeft !== null && newLeft !== null && (oldLeft > 0 || newLeft > 0);
  const lines = all.map((text, index): DiffLine => {
    const afterOld = afterOldHeader;
    afterOldHeader = false;
    if (text.startsWith("@@")) {
      const counts = HUNK.exec(text);
      oldLeft = counts ? Number(counts[1] ?? 1) : Infinity;
      newLeft = counts ? Number(counts[3] ?? 1) : Infinity;
      const start = Number(counts?.[2]);
      if (Number.isSafeInteger(start)) {
        if (fileMatch === "path") openLine ??= Math.max(1, start);
        if (fileMatch === "literal") literalLine ??= Math.max(1, start);
        firstLine ??= Math.max(1, start);
        awaitingHeader = false;
      }
      return { kind: "hunk", text };
    }
    if (text.startsWith("diff ")) {
      fileCount += 1;
      awaitingHeader = true;
      gitPaths = text.startsWith("diff --git ") ? text.slice("diff --git ".length) : undefined;
      movedTo = null;
      fileMatch = null;
      oldLeft = newLeft = null;
      return { kind: "meta", text };
    }
    if (!inHunk()) {
      // Git's rename and copy destinations are already relative to the repository.
      const moved = awaitingHeader && /^(?:rename|copy) to /.exec(text);
      if (moved) movedTo = decodePatchPath(text.slice(moved[0].length));
      const next = all[index + 1];
      if (text.startsWith("--- ") && next?.startsWith("+++ ")) {
        if (!awaitingHeader) fileCount += 1;
        awaitingHeader = false;
        hasFileHeader = true;
        const paths: PatchPaths | null = movedTo === null ? patchPaths(text, next, gitPaths) : { path: movedTo };
        if (paths && relativeEvidencePath(paths.path) === targetPath) fileMatch = "path";
        else if (paths?.literal && relativeEvidencePath(paths.literal) === targetPath) fileMatch = "literal";
        else fileMatch = null;
        gitPaths = undefined;
        movedTo = null;
        afterOldHeader = true;
        return { kind: "meta", text };
      }
      if (text.startsWith("+++ ") && afterOld) return { kind: "meta", text };
      // Before the first hunk of a patch that has one, everything is preamble (a commit message, a `---` separator).
      if ((firstHunk >= 0 && index < firstHunk) || FILE_HEADER.test(text) || text.startsWith("\\")) return { kind: "meta", text };
      // The `-- ` line that opens a format-patch signature, after the last hunk.
      if (firstHunk >= 0 && /^-- ?$/.test(text)) return { kind: "meta", text };
    }
    if (text.startsWith("+")) {
      additions += 1;
      if (newLeft !== null) newLeft -= 1;
      return { kind: "add", text };
    }
    if (text.startsWith("-")) {
      removals += 1;
      if (oldLeft !== null) oldLeft -= 1;
      return { kind: "remove", text };
    }
    if (text.startsWith("\\")) return { kind: "meta", text };
    if (oldLeft !== null) oldLeft -= 1;
    if (newLeft !== null) newLeft -= 1;
    return { kind: "context", text };
  });
  const fallback = fileCount <= 1 && (!hasFileHeader || targetPath === undefined) ? firstLine : null;
  return { lines: lines.slice(0, limit), openLine: openLine ?? literalLine ?? fallback ?? 1, additions, removals, hidden: Math.max(0, lines.length - limit) };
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
  | { kind: "note"; from: number; to: number; text: string }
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

const MAX_PARTICIPANTS = 12;
const MAX_ROWS = 200;
// Longest operators first, so `-->>` is not read as `-->` followed by `>`.
const ARROWS = ["<<-->>", "<<->>", "-->>", "->>", "--x", "-x", "--)", "-)", "-->", "->"] as const;
const PARTICIPANT = /^(?:participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/i;
const NOTE = /^note\s+(left of|right of|over)\s+([^:]+?)\s*:\s*(.*)$/i;
/** Blocks drawn as a labelled divider; `rect` and `box` only colour or group, so they draw nothing. */
const SECTION = /^(loop|alt|else|opt|par|par_over|and|critical|option|break)\b\s*(.*)$/i;
const SILENT_BLOCK = /^(?:rect|box)\b/i;
const IGNORED = /^(?:autonumber|activate|deactivate|links?|properties|details)\b/i;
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
function readMessage(line: string): Message | null {
  const colon = line.indexOf(":");
  if (colon < 0) return null;
  const head = line.slice(0, colon);
  const text = line.slice(colon + 1).trim();
  const readings: Message[] = [];
  for (let at = 1; at < head.length; at += 1) {
    const arrow = ARROWS.find((candidate) => head.startsWith(candidate, at));
    if (!arrow) continue;
    const from = head.slice(0, at).trim();
    const to = head.slice(at + arrow.length).trim().replace(/^[+-]\s*/, "");
    if (ID.test(from) && ID.test(to)) readings.push({ from, to, text, arrow });
  }
  // A non-cross operator first, then the longest operator, then the earliest: `A-->>B` is never `A-` `->>` `B`.
  const rank = (reading: Message) => (reading.arrow.endsWith("x") ? 0 : 10) + reading.arrow.length;
  return readings.reduce<Message | null>((best, reading) => (best && rank(best) >= rank(reading) ? best : reading), null);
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
  // A semicolon separates statements, like a line break, except in a `%%` comment line or ending an entity code
  // such as `#59;`.
  const lines = splitLines(source)
    .filter((line) => !line.trimStart().startsWith("%%"))
    .flatMap((line) => line.split(/(?<!#\w+);/))
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines[0]?.toLowerCase() !== "sequencediagram") return null;
  const participants: SequenceParticipant[] = [];
  const rows: SequenceRow[] = [];
  const blocks: boolean[] = [];
  let title: string | undefined;
  let accessibleTitle: string | undefined;
  let description: string | undefined;
  const at = (id: string): number => {
    const found = participants.findIndex((entry) => entry.id === id);
    if (found >= 0) return found;
    participants.push({ id, label: id });
    return participants.length - 1;
  };
  for (const line of lines.slice(1)) {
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
      if (participant[2]) participants[index]!.label = participant[2];
      continue;
    }
    const note = NOTE.exec(line);
    if (note) {
      const ids = note[2]!.split(",").map((id) => id.trim());
      if (ids.length === 0 || !ids.every((id) => ID.test(id))) return null;
      const indexes = ids.map(at);
      rows.push({ kind: "note", from: Math.min(...indexes), to: Math.max(...indexes), text: note[3]! });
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
    const message = readMessage(line);
    if (message) {
      const head = headOf(message.arrow);
      const dashed = message.arrow.includes("--");
      rows.push({
        kind: "message", from: at(message.from), to: at(message.to), text: message.text,
        tone: head === "cross" ? "danger" : dashed ? "muted" : "neutral", dashed, head,
      });
      continue;
    }
    if (SILENT_BLOCK.test(line)) {
      blocks.push(false);
      continue;
    }
    if (/^end$/i.test(line)) {
      if (blocks.pop()) rows.push({ kind: "section", text: "end", end: true });
      continue;
    }
    if (IGNORED.test(line)) continue;
    return null;
  }
  if (participants.length === 0 || participants.length > MAX_PARTICIPANTS || rows.length > MAX_ROWS) return null;
  return { title, accessibleTitle, description, participants, rows };
}

/** One line per row, for readers who cannot see the drawing. */
export function sequenceTranscript(diagram: SequenceDiagram): string[] {
  const name = (index: number) => diagram.participants[index]!.label;
  const rows = diagram.rows.map((row) => {
    if (row.kind === "section") return row.end ? "End of block" : row.text;
    if (row.kind === "note") return `Note over ${row.from === row.to ? name(row.from) : `${name(row.from)} to ${name(row.to)}`}: ${row.text}`;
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
