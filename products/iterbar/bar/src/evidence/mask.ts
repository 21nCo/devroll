import type {
  ConsoleEvidenceEvent, ErrorEvidenceEvent, EvidenceEvent, LegacyConsoleEvidenceEvent, NetworkEvidenceEvent,
  WebSocketEvidenceEvent,
} from "catchfn";

/**
 * An event as the evidence holds it: a catchfn evidence event v1. Console calls are v1 console events whose arguments
 * are all {@link MASKED}; errors have their page-written values masked; network and WebSocket events are catchfn's own.
 */
export type MaskedEvidenceEvent = LegacyConsoleEvidenceEvent | ErrorEvidenceEvent | NetworkEvidenceEvent | WebSocketEvidenceEvent;

/**
 * What every page-controlled value of a console or error event becomes in the evidence: each console argument, and an
 * error's message, name, value and script URL, are replaced whole by it, whatever they hold.
 */
export const MASKED = "[Masked]";

/** Most stack frame locations an error event keeps; the frames after them are left out. */
export const MAX_STACK_FRAMES = 50;

/** Most placeholders one console call gets in the attachment: a call with more arguments is cut to this many. */
export const MAX_ARGUMENTS = 200;

/** Most digits a frame's line or column may have; a longer number is not a location. */
const MAX_DIGITS = 9;

// The v1 values the projection keeps, spelled out here: catchfn itself is loaded lazily (see recorder.ts).
const CONSOLE_LEVELS: ReadonlySet<unknown> = new Set(["log", "info", "warn", "error", "debug"]);
const ERROR_SOURCES: ReadonlySet<unknown> = new Set(["error", "unhandledrejection"]);

/** A numeric source location read from a stack frame. */
export interface StackLocation {
  readonly line: number;
  readonly column: number;
}

/**
 * How an engine writes a stack. `"v8"`: a header holding the error's name and message, then one `at …` line per frame
 * (Chromium). `"at-sign"`: no header, one `<function>@<source>:<line>:<column>` line per frame (Firefox, Safari).
 */
export type StackStyle = "v8" | "at-sign";

/** The text of the probe error {@link engineStackStyle} creates. */
const PROBE = "iterbar-stack-style-probe";

let engineStyle: StackStyle | null | undefined;

/**
 * How this engine writes a stack, read once from a stack it writes itself: a V8 stack starts with the error's name and
 * message, the others with their top frame. `null` when that cannot be told (no stack, or an unknown shape): stacks are
 * then masked whole.
 */
export function engineStackStyle(): StackStyle | null {
  if (engineStyle === undefined) {
    try {
      const stack: unknown = new Error(PROBE).stack;
      engineStyle = typeof stack !== "string" ? null
        : stack.startsWith(`Error: ${PROBE}`) ? "v8"
          : stack.includes(PROBE) ? null : "at-sign";
    } catch {
      engineStyle = null;
    }
  }
  return engineStyle;
}

const NEWLINE = 10;
const CARRIAGE_RETURN = 13;
const SPACE = 32;
const TAB = 9;
const AT_SIGN = 64;
const COLON = 58;
const OPENING_PARENTHESIS = 40;
const CLOSING_PARENTHESIS = 41;
const LOWER_A = 97;
const LOWER_T = 116;
const DIGIT_0 = 48;
const DIGIT_9 = 57;

const isDigit = (code: number): boolean => code >= DIGIT_0 && code <= DIGIT_9;

/**
 * The location that ends the frame line `stack[start, end)`: `…:<line>:<column>`, then an optional `\r`, read backwards
 * over at most a fixed number of characters. A `parenthesized` frame (one with a `(` after its `at `) must close with
 * `)` right after the location, and any other must not end with one. `null` when the line does not end that way or a
 * number has more than {@link MAX_DIGITS} digits. `step` is called once per character read.
 */
function frameLocation(stack: string, start: number, end: number, parenthesized: boolean, step: () => void): StackLocation | null {
  let at = end - 1;
  const peek = (): number => {
    step();
    return at >= start ? stack.charCodeAt(at) : -1;
  };
  if (peek() === CARRIAGE_RETURN) at -= 1;
  const closed = peek() === CLOSING_PARENTHESIS;
  if (closed !== parenthesized) return null;
  if (closed) at -= 1;
  const number = (): number | null => {
    let value = 0;
    let scale = 1;
    let digits = 0;
    for (let code = peek(); isDigit(code); code = peek()) {
      digits += 1;
      if (digits > MAX_DIGITS) return null;
      value += (code - DIGIT_0) * scale;
      scale *= 10;
      at -= 1;
    }
    return digits === 0 ? null : value;
  };
  const column = number();
  if (column === null || peek() !== COLON) return null;
  at -= 1;
  const line = number();
  if (line === null || peek() !== COLON) return null;
  // Something must name the source right before the line: `at :1:2`, `(:1:2)` and `@:1:2` are not frames.
  at -= 1;
  const named = peek();
  return named === -1 || named === SPACE || named === TAB || named === OPENING_PARENTHESIS || named === AT_SIGN
    ? null
    : { line, column };
}

/** How {@link scanStackLocations} reads a stack. */
export interface StackShape {
  /** How the engine that wrote the stack writes one. */
  readonly style: StackStyle;
  /**
   * How many lines the header takes in a `"v8"` stack (its error's name and message, each of which may span lines):
   * none of them is read as a frame, whatever it holds. Ignored for an `"at-sign"` stack, which has none.
   */
  readonly headerLines: number;
}

/**
 * The numeric `line:column` locations of a stack's frames, top first, at most `maxFrames` of them. The header of a
 * `"v8"` stack is skipped, and a frame is then a line that starts with `at ` after its indentation; in an `"at-sign"`
 * stack a frame is a line that holds an `@`. Either ends with `:<line>:<column>`, in parentheses when the `at ` frame
 * opened one. Any other line, and every other part of a frame (function names, file names, URLs), is left out. Each
 * character is read a bounded number of times, so the work is linear in the stack's length whatever it holds; `steps`
 * counts the characters read.
 */
export function scanStackLocations(
  stack: string, shape: StackShape, maxFrames = MAX_STACK_FRAMES,
): { locations: StackLocation[]; steps: number } {
  const locations: StackLocation[] = [];
  let steps = 0;
  const step = (): void => {
    steps += 1;
  };
  const v8 = shape.style === "v8";
  let header = v8 ? shape.headerLines : 0;
  let lineStart = 0;
  let indented = true;
  let framed = false;
  let parenthesized = false;
  for (let index = 0; index <= stack.length && locations.length < maxFrames; index += 1) {
    step();
    const code = index < stack.length ? stack.charCodeAt(index) : NEWLINE;
    if (code === NEWLINE) {
      const location = framed && header <= 0 ? frameLocation(stack, lineStart, index, parenthesized, step) : null;
      if (location) locations.push(location);
      header -= 1;
      lineStart = index + 1;
      indented = true;
      framed = false;
      parenthesized = false;
      continue;
    }
    if (!v8) {
      if (code === AT_SIGN) framed = true;
      continue;
    }
    if (code === OPENING_PARENTHESIS) parenthesized = true;
    if (indented) {
      if (code === SPACE || code === TAB) continue;
      indented = false;
      // `at ` read here once per line: three more characters at most.
      if (code === LOWER_A) {
        step();
        if (stack.charCodeAt(index + 1) === LOWER_T) {
          step();
          if (stack.charCodeAt(index + 2) === SPACE) framed = true;
        }
      }
    }
  }
  return { locations, steps };
}

/** How many line breaks a recorded name or message holds: the lines it adds to a V8 stack's header. */
function lineBreaks(value: unknown): number {
  if (typeof value !== "string") return 0;
  let count = 0;
  for (let index = value.indexOf("\n"); index !== -1; index = value.indexOf("\n", index + 1)) count += 1;
  return count;
}

const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isLocationNumber = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < 10 ** MAX_DIGITS;

/**
 * A console call as the v1 attachment holds it: its level and one placeholder per argument. catchfn (0.2.0 and later)
 * records only the call's level and argument count (a v2 event), never an argument, so no argument is read here
 * either. A v1 console event has no field for a source location, so none is kept.
 */
function maskConsole(event: ConsoleEvidenceEvent, seq: number, timestamp: number): LegacyConsoleEvidenceEvent | null {
  const { level, argumentCount } = event as Partial<Record<keyof ConsoleEvidenceEvent, unknown>>;
  if (!CONSOLE_LEVELS.has(level) || !isSeq(argumentCount)) return null;
  const args = Array.from({ length: Math.min(argumentCount, MAX_ARGUMENTS) }, () => MASKED);
  return { schemaVersion: 1, kind: "console", seq, timestamp, level: level as ConsoleEvidenceEvent["level"], args };
}

function maskError(event: ErrorEvidenceEvent, seq: number, timestamp: number, style: StackStyle | null): ErrorEvidenceEvent | null {
  const source = event.source;
  if (!ERROR_SOURCES.has(source)) return null;
  // Each field is read once, and the event is built only from fixed values and verified numbers: no field the page
  // controls is copied, so none can stand in for another.
  const { message, name, stack, filename, lineno, colno, value } = event as Partial<Record<keyof ErrorEvidenceEvent, unknown>>;
  const masked: ErrorEvidenceEvent = { schemaVersion: 1, kind: "error", seq, timestamp, source, message: MASKED };
  if (name !== undefined) masked.name = MASKED;
  if (typeof stack === "string") {
    // A V8 stack's header is the error's name and message, so it spans one line more than the line breaks in them: the
    // recorded name and message are read for that count only. For an `error` event the message is the error event's
    // own, which also holds the name: counting the name again only skips more, never less.
    // catchfn has already replaced each URL in the stack, with the location after it, by its own marker: such a frame
    // ends with no location and is left out, like any other line that is not a frame.
    const headerLines = 1 + lineBreaks(name) + lineBreaks(message);
    const locations = style === null ? [] : scanStackLocations(stack, { style, headerLines }).locations;
    masked.stack = locations.length === 0
      ? MASKED
      : locations.map(({ line, column }) => `${MASKED}:${line}:${column}`).join("\n");
  }
  if (filename !== undefined) masked.filename = MASKED;
  if (isLocationNumber(lineno)) masked.lineno = lineno;
  if (isLocationNumber(colno)) masked.colno = colno;
  if (value !== undefined) masked.value = MASKED;
  return masked;
}

/**
 * The event as the evidence may hold it, or `null` to leave it out. Network and WebSocket events are kept as catchfn
 * recorded them (it redacts their URLs and headers and never records a body). A console or error event is rebuilt as
 * a v1 event from its kind, time, capture order, console level or error source, argument count and verified numeric
 * source locations, with every value the page wrote replaced whole by {@link MASKED}: a console call's v2 argument
 * count becomes that many placeholders. Any other kind, and an event whose
 * fixed fields are not what catchfn records, is left out. A stack is read as `style` writes one (this engine's by
 * default), and masked whole when that is `null`. Never throws.
 */
export function maskEvidenceEvent(event: EvidenceEvent, style: StackStyle | null = engineStackStyle()): MaskedEvidenceEvent | null {
  try {
    const kind: unknown = event.kind;
    if (kind === "network" || kind === "websocket") return event as NetworkEvidenceEvent | WebSocketEvidenceEvent;
    if (kind !== "console" && kind !== "error") return null;
    const seq: unknown = event.seq;
    const timestamp: unknown = event.timestamp;
    // catchfn records console calls as v2 events and errors as v1 events; any other version is left out.
    if (event.schemaVersion !== (kind === "console" ? 2 : 1) || !isSeq(seq) || !Number.isSafeInteger(timestamp)) return null;
    return kind === "console"
      ? maskConsole(event as ConsoleEvidenceEvent, seq, timestamp as number)
      : maskError(event as ErrorEvidenceEvent, seq, timestamp as number, style);
  } catch {
    return null;
  }
}
