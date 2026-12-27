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

/** The list's heading: GitHub issues when every issue links to github.com, otherwise Linear issues. */
export function issuesTitle({ issues }: IssuesEvidence): string {
  const github = issues.length > 0 && issues.every(({ url }) => {
    const href = safeHref(url);
    return href !== undefined && new URL(href).hostname === "github.com";
  });
  return github ? "GitHub issues" : "Linear issues";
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
const FORMAT_PATCH_FROM = /^From [0-9a-f]{40}(?:[0-9a-f]{24})? Mon Sep 17 00:00:00 2001$/;
const MAIL_HEADER = /^(?:From|Date|Subject|To|Cc|Message-ID|In-Reply-To|References):./i;
/** Git's own metadata rows, matched closely enough to leave out message prose such as "rename the helper". */
const GIT_METADATA = /^(?:(?:dis)?similarity index \d+%$|(?:rename|copy) (?:from|to) |(?:old|new|new file|deleted file) mode \d{6}$|index [0-9a-f]+\.\.[0-9a-f]+|Binary files )/;
const MAIL_FIELD = /^[\w-]+:/;
const FOLDED_FIELD = /^[ \t]+\S/;
const DIFFSTAT_ROW = /^ .+ \| +(?:\d+(?: [+-]+)?|Bin(?: .*)?)$/;
const DIFFSTAT_TOTAL = /^ \d+ files? changed(?:,|$)/;
/** The rows Git writes after the total for new, deleted and mode-changed files. */
const SUMMARY_MODE_ROW = /^ (?:(?:create|delete) mode \d{6} .|mode change \d{6} => \d{6}(?: |$))/;
/** The rows Git writes after the total for renamed, copied and rewritten files. */
const SUMMARY_MOVE_ROW = /^ (?:rename|copy|rewrite) .+ \(\d+%\)[ \t]*$/;
const GIT_VERSION = /^\d+\.\d+\.(?:\d+|GIT)(?:[.-][\w.-]+)?(?: \([^)]*\))?$/;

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

interface DiffNavigation {
  targetPath: string | undefined;
  openLine: number | null;
  literalLine: number | null;
  firstLine: number | null;
  fileCount: number;
  hasFileHeader: boolean;
  awaitingHeader: boolean;
  gitPaths: string | undefined;
  movedTo: string | null;
  fileMatch: "path" | "literal" | null;
}

function hasFileNames(lines: readonly string[], index: number, end: number): boolean {
  return index + 1 < end && !!lines[index]?.startsWith("--- ") && !!lines[index + 1]?.startsWith("+++ ");
}

/** Whether two file header lines have Git's a/ and b/ prefixes, unlike edits such as "--- old" and "+++ new". */
function hasGitFileNames(lines: readonly string[], index: number): boolean {
  return /^--- (?:"?a\/|\/dev\/null)/.test(lines[index] ?? "") && /^\+\+\+ (?:"?b\/|\/dev\/null)/.test(lines[index + 1] ?? "");
}

function startsFilePatch(lines: readonly string[], index: number, end: number): boolean {
  return index + 2 < end && hasFileNames(lines, index, end) && HUNK.test(lines[index + 2]!);
}

/** Whether header fields with a sender, subject or other mail field start here. MIME fields can come first. */
function hasMailHeaders(lines: readonly string[], index: number): boolean {
  if (!MAIL_FIELD.test(lines[index] ?? "")) return false;
  for (let at = index; at < lines.length && (MAIL_FIELD.test(lines[at]!) || FOLDED_FIELD.test(lines[at]!)); at += 1) {
    if (MAIL_HEADER.test(lines[at]!)) return true;
  }
  return false;
}

/** Git's file summary after a mail separator: one row per file, the total, any mode or rename rows, then a blank line. */
function hasFileSummary(lines: readonly string[], index: number): boolean {
  let at = index;
  while (DIFFSTAT_ROW.test(lines[at] ?? "")) at += 1;
  if (at === index || !DIFFSTAT_TOTAL.test(lines[at] ?? "")) return false;
  at += 1;
  while (SUMMARY_MODE_ROW.test(lines[at] ?? "") || SUMMARY_MOVE_ROW.test(lines[at] ?? "")) at += 1;
  return lines[at] === "";
}

/** Whether an envelope-like line belongs to the message of an excerpt that starts at its Subject line. */
function isQuotedEnvelope(lines: readonly string[], start: number, index: number): boolean {
  if (!lines[start]!.startsWith("Subject:") || hasMailHeaders(lines, index + 1)) return false;
  for (let before = start + 1; before < index; before += 1) {
    const line = lines[before]!;
    if (/^(?:@@|diff )/.test(line) || GIT_METADATA.test(line) || hasFileNames(lines, before, index)) return false;
  }
  let patchFollows = false;
  for (let after = index + 1; after < lines.length && !FORMAT_PATCH_FROM.test(lines[after]!); after += 1) {
    patchFollows ||= startsFilePatch(lines, after, lines.length);
  }
  return patchFollows;
}

/**
 * The first hunk of a Subject-only excerpt. A hunk header quoted in the message is skipped when real file headers
 * follow it, unless the lines between can be the hunk's own edits.
 */
function firstSubjectHunk(lines: readonly string[], hunk: number, end: number): number {
  if (hasFileNames(lines, hunk - 2, end)) return hunk;
  let oldLeft = 0;
  let newLeft = 0;
  let edited = false;
  // Rows the latest header declares, less its edits. More edits than declared rows are message text.
  let deletionsLeft = 0;
  let additionsLeft = 0;
  const overfull = () => deletionsLeft < 0 || additionsLeft < 0;
  // Message text after any header so far, and after the latest one only.
  let prose = false;
  let ownProse = false;
  // A "---" row is the mail's separator or a deleted "--" line. It is a deletion when the declared counts then fit.
  let dashes = 0;
  let onlyRows = true;
  const dashesFit = (left: number) => dashes > 0 && onlyRows && oldLeft === left && newLeft + dashes === left;
  for (let index = hunk; index < end; index += 1) {
    const line = lines[index]!;
    if (dashesFit(0)) {
      if (line === "") continue;
      if (line.startsWith("@@") || FILE_HEADER.test(line) || hasFileNames(lines, index, end)) return hunk;
    }
    if (startsFilePatch(lines, index, end)) {
      if (dashesFit(1)) return hunk;
      // The two header lines can instead be the last deletion and addition of a real hunk.
      const completesHunk = oldLeft === 1 && newLeft === 1;
      const quoted = edited
        ? overfull() || ((oldLeft > 0 || newLeft > 0)
          && (ownProse || (prose && (!completesHunk || hasGitFileNames(lines, index)))))
        : prose || !completesHunk;
      return quoted ? index + 2 : hunk;
    }
    if (line.startsWith("@@")) {
      const counts = HUNK.exec(line);
      if (edited || !counts) return hunk;
      oldLeft = Number(counts[1] ?? 1);
      newLeft = Number(counts[3] ?? 1);
      deletionsLeft = oldLeft;
      additionsLeft = newLeft;
      ownProse = false;
      dashes = 0;
      onlyRows = true;
    } else if (FILE_HEADER.test(line)) {
      if (edited && !overfull()) return hunk;
      prose = ownProse = true;
      onlyRows = false;
    } else if (/^[+-]/.test(line) && line !== "---") {
      edited = true;
      if (line.startsWith("+")) {
        newLeft -= 1;
        additionsLeft -= 1;
      } else {
        oldLeft -= 1;
        deletionsLeft -= 1;
      }
    } else if (!line.startsWith("\\")) {
      // Hunk rows start with a space or are blank, so other text and the mail's "---" line belong to the message.
      const row = line === "" || line.startsWith(" ");
      if (!row) prose = ownProse = true;
      if (line === "---") dashes += 1;
      // A lone row that resembles the summary's total can be the hunk's own context.
      if (line === "---" ? hasFileSummary(lines, index + 1) : !row) onlyRows = false;
      oldLeft -= 1;
      newLeft -= 1;
    }
  }
  return hunk;
}

/** Finds the start of one mail message's patch, including mode changes with no hunk. */
function mailBodyStart(lines: readonly string[], start: number, end: number, hasMailEnvelope: boolean): number {
  let fileNames: number | undefined;
  for (let index = start + 1; index < end; index += 1) {
    const line = lines[index]!;
    if (line.startsWith("diff --git ")) return index;
    if (hasMailEnvelope && fileNames === undefined && hasFileNames(lines, index, end)) fileNames = index;
  }
  // Without an envelope or an explicit diff boundary, render the whole Subject-prefixed excerpt.
  return hasMailEnvelope ? fileNames ?? end : start;
}

function readDiffBody(
  all: readonly string[], start: number, end: number, hasMailEnvelope: boolean,
  nav: DiffNavigation, emit: (kind: DiffLineKind, text: string) => void,
): void {
  const subjectExcerpt = all[start]?.startsWith("Subject:");
  let firstHunk = start;
  while (firstHunk < end && !all[firstHunk]!.startsWith("@@")) firstHunk += 1;
  if (subjectExcerpt && firstHunk < end) firstHunk = firstSubjectHunk(all, firstHunk, end);
  // Rows before this one are headers or message text. Without a hunk, a Subject-only message ends at Git's metadata.
  let patchStart = firstHunk < end ? firstHunk : start;
  if (subjectExcerpt && firstHunk === end) {
    const metadata = all.findIndex((text, index) => index > start && index < end && GIT_METADATA.test(text));
    if (metadata >= 0) patchStart = metadata;
  }
  let last = end - 1;
  while (last >= start && all[last] === "") last -= 1;
  // Require a version footer for raw excerpts. A lone "--" can still be a deletion after a short hunk.
  const signed = (subjectExcerpt || hasMailEnvelope || firstHunk < end) && last > start
    && /^-- ?$/.test(all[last - 1]!) && GIT_VERSION.test(all[last]!);
  const bodyEnd = signed && !subjectExcerpt ? last - 1 : end;

  // Lines left in the current hunk: null outside a hunk, Infinity when the header gave no counts.
  let oldLeft: number | null = null;
  let newLeft: number | null = null;
  let afterOldHeader = false;
  const inHunk = () => oldLeft !== null && newLeft !== null && (oldLeft > 0 || newLeft > 0);
  const classify = (text: string, index: number): DiffLineKind => {
    const afterOld = afterOldHeader;
    afterOldHeader = false;
    if (text.startsWith("@@") && index >= firstHunk) {
      const counts = HUNK.exec(text);
      oldLeft = counts ? Number(counts[1] ?? 1) : Infinity;
      newLeft = counts ? Number(counts[3] ?? 1) : Infinity;
      const hunkStart = Number(counts?.[2]);
      if (Number.isSafeInteger(hunkStart)) {
        if (nav.fileMatch === "path") nav.openLine ??= Math.max(1, hunkStart);
        if (nav.fileMatch === "literal") nav.literalLine ??= Math.max(1, hunkStart);
        nav.firstLine ??= Math.max(1, hunkStart);
        nav.awaitingHeader = false;
      }
      return "hunk";
    }
    if (text.startsWith("diff ")) {
      nav.fileCount += 1;
      nav.awaitingHeader = true;
      nav.gitPaths = text.startsWith("diff --git ") ? text.slice("diff --git ".length) : undefined;
      nav.movedTo = null;
      nav.fileMatch = null;
      oldLeft = newLeft = null;
      return "meta";
    }
    if (!inHunk()) {
      // Git's rename and copy destinations are already relative to the repository.
      const moved = nav.awaitingHeader && /^(?:rename|copy) to /.exec(text);
      if (moved) nav.movedTo = decodePatchPath(text.slice(moved[0].length));
      if (hasFileNames(all, index, bodyEnd)) {
        const next = all[index + 1]!;
        if (!nav.awaitingHeader) nav.fileCount += 1;
        nav.awaitingHeader = false;
        nav.hasFileHeader = true;
        const paths: PatchPaths | null = nav.movedTo === null ? patchPaths(text, next, nav.gitPaths) : { path: nav.movedTo };
        if (paths && relativeEvidencePath(paths.path) === nav.targetPath) nav.fileMatch = "path";
        else if (paths?.literal && relativeEvidencePath(paths.literal) === nav.targetPath) nav.fileMatch = "literal";
        else nav.fileMatch = null;
        nav.gitPaths = undefined;
        nav.movedTo = null;
        afterOldHeader = true;
        return "meta";
      }
      if (text.startsWith("+++ ") && afterOld) return "meta";
      if (index < patchStart || FILE_HEADER.test(text) || text.startsWith("\\")) return "meta";
      // A bare "--" that ends the excerpt after a hunk, apart from blank lines, is a deleted "-" line, not a separator.
      const deletedDash = text === "--" && index === last && oldLeft !== null;
      if (subjectExcerpt && patchStart > start && /^-- ?$/.test(text) && !deletedDash) return "meta";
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
    // In an open hunk of a Subject-only excerpt, the same two lines can still be content.
    if (subjectExcerpt && signed && index === last - 1 && !inHunk()) break;
    emit(classify(text, index), text);
  }
}

/**
 * Counts every added and removed line, storing only the rows drawn. Hunk sizes distinguish file headers from edits,
 * and signed format-patch mail contributes only the patch itself, including when it contains no hunks.
 */
export function diffView(patch: string, limit = MAX_DIFF_LINES, path?: string): DiffView {
  // Patches split on line feeds only: a carriage return inside a line is content.
  const all = patch.replace(/\r?\n$/, "").split(/\r?\n/);
  const mail = FORMAT_PATCH_FROM.test(all[0] ?? "") || !!all[0]?.startsWith("Subject:");
  const lines: DiffLine[] = [];
  const nav: DiffNavigation = {
    targetPath: path === undefined ? undefined : relativeEvidencePath(path),
    openLine: null, literalLine: null, firstLine: null, fileCount: 0, hasFileHeader: false,
    awaitingHeader: false, gitPaths: undefined, movedTo: null, fileMatch: null,
  };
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
    if (end < all.length && (!mail || !FORMAT_PATCH_FROM.test(all[end]!) || isQuotedEnvelope(all, start, end))) continue;
    const hasMailEnvelope = FORMAT_PATCH_FROM.test(all[start]!);
    const body = mail ? mailBodyStart(all, start, end, hasMailEnvelope) : start;
    readDiffBody(all, body, end, hasMailEnvelope, nav, emit);
    // A message's rename or copy never names a file in the next message.
    Object.assign(nav, { awaitingHeader: false, gitPaths: undefined, movedTo: null, fileMatch: null } satisfies Partial<DiffNavigation>);
    start = end;
  }
  const fallback = nav.fileCount <= 1 && (!nav.hasFileHeader || nav.targetPath === undefined) ? nav.firstLine : null;
  return { lines, openLine: nav.openLine ?? nav.literalLine ?? fallback ?? 1, additions, removals, hidden };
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
