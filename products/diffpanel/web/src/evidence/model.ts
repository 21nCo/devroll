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

/** The code's own URL, or a GitHub blob link built from an `owner/name` repo, the commit and the line range. */
export function codeUrl(code: CodeEvidence): string | undefined {
  const own = safeHref(code.url);
  if (own) return own;
  const match = code.repo ? GITHUB_REPO.exec(code.repo.trim()) : null;
  if (!match) return undefined;
  const path = code.path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  const lines = code.startLine === code.endLine ? `L${code.startLine}` : `L${code.startLine}-L${code.endLine}`;
  return `https://github.com/${match[1]}/${match[2]}/blob/${encodeURIComponent(code.commit)}/${path}#${lines}`;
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

/** Classifies each line of a unified patch and counts added and removed lines over the whole patch. */
export function diffView(patch: string, limit = MAX_DIFF_LINES): DiffView {
  const all = splitLines(patch);
  let additions = 0;
  let removals = 0;
  let inHunk = false;
  const lines = all.map((text): DiffLine => {
    if (text.startsWith("@@")) {
      inHunk = true;
      return { kind: "hunk", text };
    }
    // File headers come before the first hunk; inside a hunk "--- x" is a removed line.
    if (!inHunk && /^(?:diff |index |--- |\+\+\+ |new file|deleted file|similarity |rename |old mode|new mode)/.test(text)) {
      return { kind: "meta", text };
    }
    if (text.startsWith("diff ")) {
      inHunk = false;
      return { kind: "meta", text };
    }
    if (text.startsWith("+")) {
      additions += 1;
      return { kind: "add", text };
    }
    if (text.startsWith("-")) {
      removals += 1;
      return { kind: "remove", text };
    }
    return { kind: text.startsWith("\\") ? "meta" : "context", text };
  });
  return { lines: lines.slice(0, limit), additions, removals, hidden: Math.max(0, lines.length - limit) };
}

export type Tone = "neutral" | "muted" | "danger";

export interface SequenceParticipant {
  id: string;
  label: string;
}

export type SequenceRow =
  | { kind: "message"; from: number; to: number; text: string; tone: Tone; dashed: boolean; arrow: "filled" | "open" | "cross" }
  | { kind: "note"; from: number; to: number; text: string };

export interface SequenceDiagram {
  title?: string;
  participants: SequenceParticipant[];
  rows: SequenceRow[];
}

const MAX_PARTICIPANTS = 12;
const MAX_ROWS = 200;
const ARROW = /^(.+?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*([+-]?)\s*(.+?)\s*:\s*(.*)$/;
const PARTICIPANT = /^(?:participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/i;
const NOTE = /^note\s+(left of|right of|over)\s+([^:]+?)\s*:\s*(.*)$/i;
const IGNORED = /^(?:autonumber|activate|deactivate|loop|alt|else|opt|par|and|critical|break|rect|end|box|create|destroy|links?)\b/i;

/**
 * Reads the subset of Mermaid's sequence syntax agents write: participants (with `as` labels), messages and notes.
 * Cross arrows (`-x`) are failures and draw in the danger tone; dashed arrows are replies and draw muted. Notes are
 * the diagram's refs and draw as small labels over their participants. Blocks such as `loop` and `alt` are read
 * through, so their messages still show in order. Returns null when the source is not a sequence diagram this
 * reader can draw; the caller then shows the source as text.
 */
export function parseSequence(source: string): SequenceDiagram | null {
  const lines = splitLines(source).map((line) => line.trim()).filter((line) => line && !line.startsWith("%%"));
  if (lines[0]?.toLowerCase() !== "sequencediagram") return null;
  const participants: SequenceParticipant[] = [];
  const rows: SequenceRow[] = [];
  let title: string | undefined;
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
    const participant = PARTICIPANT.exec(line);
    if (participant) {
      const index = at(participant[1]!);
      if (participant[2]) participants[index]!.label = participant[2];
      continue;
    }
    const note = NOTE.exec(line);
    if (note) {
      const ids = note[2]!.split(",").map((id) => id.trim()).filter(Boolean);
      if (ids.length === 0) return null;
      const indexes = ids.map(at);
      rows.push({ kind: "note", from: Math.min(...indexes), to: Math.max(...indexes), text: note[3]! });
      continue;
    }
    const message = ARROW.exec(line);
    if (!message) {
      if (IGNORED.test(line)) continue;
      return null;
    }
    const arrow = message[2]!;
    const cross = arrow.endsWith("x");
    const dashed = arrow.startsWith("--");
    rows.push({
      kind: "message", from: at(message[1]!), to: at(message[4]!), text: message[5]!,
      tone: cross ? "danger" : dashed ? "muted" : "neutral",
      dashed, arrow: cross ? "cross" : arrow.endsWith(">>") || arrow.endsWith(")") ? "filled" : "open",
    });
  }
  if (participants.length === 0 || participants.length > MAX_PARTICIPANTS || rows.length > MAX_ROWS) return null;
  return { title, participants, rows };
}

/** A tone for an issue state chip, from the words Linear's workflow states use. */
export function stateTone(state: string): "ok" | "info" | "warn" | "danger" | "" {
  const value = state.toLowerCase();
  if (/(done|complete|merged|shipped)/.test(value)) return "ok";
  if (/(cancel|duplicate|won.?t)/.test(value)) return "danger";
  if (/(block|hold|stuck)/.test(value)) return "warn";
  if (/(progress|review|started)/.test(value)) return "info";
  return "";
}
