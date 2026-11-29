import type { ConsoleEvidenceEvent, ErrorEvidenceEvent, EvidenceEvent } from "catchfn";

/**
 * What every page-controlled value of a console or error event becomes in the evidence: each console argument, and an
 * error's message, name, value and script URL, are replaced whole by it, whatever they hold.
 */
export const MASKED = "[Masked]";

/** Most stack frame locations an error event keeps; the frames after them are left out. */
export const MAX_STACK_FRAMES = 50;

/** Most console arguments counted: catchfn keeps no more than this many of one call. */
const MAX_ARGUMENTS = 200;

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
 * The location that ends the frame line `stack[start, end)`: `…:<line>:<column>`, then an optional `)` and `\r`, read
 * backwards over at most a fixed number of characters. `null` when the line does not end that way or a number has
 * more than {@link MAX_DIGITS} digits. `step` is called once per character read.
 */
function frameLocation(stack: string, start: number, end: number, step: () => void): StackLocation | null {
  let at = end - 1;
  const peek = (): number => {
    step();
    return at >= start ? stack.charCodeAt(at) : -1;
  };
  if (peek() === CARRIAGE_RETURN) at -= 1;
  if (peek() === CLOSING_PARENTHESIS) at -= 1;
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

/**
 * The numeric `line:column` locations of a stack's frames, top first, at most `maxFrames` of them. A frame is a line
 * that starts with `at ` after its indentation (V8) or holds an `@` (SpiderMonkey, JavaScriptCore), and ends with
 * `:<line>:<column>`, optionally in parentheses; any other line, and every other part of a frame (function names,
 * file names, URLs), is left out. Each character is read a bounded number of times, so the work is linear in the
 * stack's length whatever it holds; `steps` counts the characters read.
 */
export function scanStackLocations(stack: string, maxFrames = MAX_STACK_FRAMES): { locations: StackLocation[]; steps: number } {
  const locations: StackLocation[] = [];
  let steps = 0;
  const step = (): void => {
    steps += 1;
  };
  let lineStart = 0;
  let indented = true;
  let framed = false;
  for (let index = 0; index <= stack.length && locations.length < maxFrames; index += 1) {
    step();
    const code = index < stack.length ? stack.charCodeAt(index) : NEWLINE;
    if (code === NEWLINE) {
      const location = framed ? frameLocation(stack, lineStart, index, step) : null;
      if (location) locations.push(location);
      lineStart = index + 1;
      indented = true;
      framed = false;
      continue;
    }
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
    if (code === AT_SIGN) framed = true;
  }
  return { locations, steps };
}

const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isLocationNumber = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < 10 ** MAX_DIGITS;

function maskConsole(event: ConsoleEvidenceEvent, seq: number, timestamp: number): ConsoleEvidenceEvent | null {
  const level = event.level;
  if (!CONSOLE_LEVELS.has(level)) return null;
  const args: unknown = event.args;
  const length: unknown = Array.isArray(args) ? args.length : 0;
  const count = Number.isSafeInteger(length) ? Math.min(length as number, MAX_ARGUMENTS) : 0;
  return { schemaVersion: 1, kind: "console", seq, timestamp, level, args: Array.from({ length: count }, () => MASKED) };
}

function maskError(event: ErrorEvidenceEvent, seq: number, timestamp: number): ErrorEvidenceEvent | null {
  const source = event.source;
  if (!ERROR_SOURCES.has(source)) return null;
  // Each field is read once, and the event is built only from fixed values and verified numbers: no field the page
  // controls is copied, so none can stand in for another.
  const { name, stack, filename, lineno, colno, value } = event as Partial<Record<keyof ErrorEvidenceEvent, unknown>>;
  const masked: ErrorEvidenceEvent = { schemaVersion: 1, kind: "error", seq, timestamp, source, message: MASKED };
  if (name !== undefined) masked.name = MASKED;
  if (typeof stack === "string") {
    const { locations } = scanStackLocations(stack);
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
 * recorded them (it redacts their URLs and headers and never records a body). A console or error event is rebuilt
 * from its kind, time, capture order, console level or error source, argument count and verified numeric source
 * locations, with every value the page wrote replaced whole by {@link MASKED}. Any other kind, and an event whose
 * fixed fields are not what catchfn records, is left out. Never throws.
 */
export function maskEvidenceEvent(event: EvidenceEvent): EvidenceEvent | null {
  try {
    const kind: unknown = event.kind;
    if (kind === "network" || kind === "websocket") return event;
    if (kind !== "console" && kind !== "error") return null;
    const seq: unknown = event.seq;
    const timestamp: unknown = event.timestamp;
    if (event.schemaVersion !== 1 || !isSeq(seq) || !Number.isSafeInteger(timestamp)) return null;
    return kind === "console"
      ? maskConsole(event as ConsoleEvidenceEvent, seq, timestamp as number)
      : maskError(event as ErrorEvidenceEvent, seq, timestamp as number);
  } catch {
    return null;
  }
}
