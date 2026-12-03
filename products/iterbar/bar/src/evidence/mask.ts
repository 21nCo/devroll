import type {
  ConsoleEvidenceEvent, ErrorEvidenceEvent, EvidenceEvent, LegacyConsoleEvidenceEvent, NetworkEvidenceEvent,
  WebSocketEvidenceEvent,
} from "catchfn";
import { MAX_EVIDENCE_BYTES } from "./limits.js";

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

/**
 * Bytes the serialized evidence file and one console event take besides the event's placeholders: its fixed fields and
 * the file's envelope, with room to spare.
 */
const CONSOLE_EVENT_OVERHEAD_BYTES = 1024;

/**
 * Most arguments a console call may have to be kept: one with more is left out whole ({@link OMITTED}), since its
 * placeholders alone (`"[Masked]",` each) could not fit in a file of {@link MAX_EVIDENCE_BYTES}. A call kept always has
 * one placeholder per argument, never fewer.
 */
export const MAX_CONSOLE_ARGUMENTS = Math.floor(
  (MAX_EVIDENCE_BYTES - CONSOLE_EVENT_OVERHEAD_BYTES) / (JSON.stringify(MASKED).length + 1),
);

/**
 * What {@link maskEvidenceEvent} returns for an event the attachment can never hold (a console call with more than
 * {@link MAX_CONSOLE_ARGUMENTS} arguments): it is left out whole and counted in the file's `omittedEvents`.
 */
export const OMITTED: unique symbol = Symbol("omitted evidence event");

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

/** Most objects of `Error`'s prototype chain {@link hasStackFormatter} looks through. */
const MAX_PROTOTYPE_DEPTH = 16;

/**
 * Whether `Error` or an object of its prototype chain has a `prepareStackTrace` property: a V8 stack formatter the page
 * (or the runtime) installed, which may write any stack at all. Read with property descriptors only, so no getter runs.
 * `true` when the chain cannot be read.
 */
function hasStackFormatter(): boolean {
  try {
    let target: object | null = Error;
    // At most MAX_PROTOTYPE_DEPTH objects are read; a longer chain counts as one with a formatter.
    for (let depth = 0; depth < MAX_PROTOTYPE_DEPTH; depth += 1) {
      if (target === null) return false;
      if (Object.getOwnPropertyDescriptor(target, "prepareStackTrace") !== undefined) return true;
      target = Reflect.getPrototypeOf(target);
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * How this engine writes a stack, read once from a stack it writes itself: a V8 stack starts with the error's name and
 * message; an at-sign stack starts with its top frame, a line {@link scanStackLocations} reads a location from. `null`
 * when that cannot be told: no stack, an empty one, one of any other shape, or a stack formatter (`prepareStackTrace`)
 * installed before or while the probe's stack was written. Stacks are then masked whole.
 */
export function engineStackStyle(): StackStyle | null {
  if (engineStyle === undefined) {
    try {
      // Reading the probe's stack can invoke an installed formatter.
      if (hasStackFormatter()) {
        engineStyle = null;
        return engineStyle;
      }
      const stack: unknown = new Error(PROBE).stack;
      // Check again in case a formatter appeared while the probe was written.
      if (hasStackFormatter() || typeof stack !== "string" || stack.length === 0) {
        engineStyle = null;
      } else if (stack.startsWith(`Error: ${PROBE}`)) {
        engineStyle = "v8";
      } else {
        const lineEnd = stack.indexOf("\n");
        const topFrame = lineEnd === -1 ? stack : stack.slice(0, lineEnd);
        engineStyle = !stack.includes(PROBE) && scanStackLocations(topFrame, 1).locations.length === 1 ? "at-sign" : null;
      }
    } catch {
      engineStyle = null;
    }
  }
  return engineStyle;
}

/** Forgets the engine style {@link engineStackStyle} has read, so the next call probes again. For tests only. */
export function resetEngineStackStyle(): void {
  engineStyle = undefined;
}

const NEWLINE = 10;
const CARRIAGE_RETURN = 13;
const SPACE = 32;
const TAB = 9;
const AT_SIGN = 64;
const COLON = 58;
const OPENING_PARENTHESIS = 40;
const CLOSING_PARENTHESIS = 41;
const DIGIT_0 = 48;
const DIGIT_9 = 57;

const isDigit = (code: number): boolean => code >= DIGIT_0 && code <= DIGIT_9;
const isBlank = (code: number): boolean => code === SPACE || code === TAB;

/**
 * The location that ends the frame line `stack[start, end)`: `…<source>:<line>:<column>`, then an optional `\r`, read
 * backwards over at most a fixed number of characters. `null` when the line does not end that way (a closing `)`
 * included), nothing names the source, or a number has more than {@link MAX_DIGITS} digits. `step` is called once per
 * character read.
 */
function frameLocation(stack: string, start: number, end: number, step: () => void): StackLocation | null {
  let at = end - 1;
  const peek = (): number => {
    step();
    return at >= start ? stack.charCodeAt(at) : -1;
  };
  if (peek() === CARRIAGE_RETURN) at -= 1;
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
  // Something must name the source right before the line: `@:1:2` and `@x (:1:2` are not frames.
  at -= 1;
  const named = peek();
  return named === -1 || isBlank(named) || named === OPENING_PARENTHESIS || named === CLOSING_PARENTHESIS || named === AT_SIGN
    ? null
    : { line, column };
}

/**
 * The numeric `line:column` locations of an at-sign stack's frames (as Firefox and Safari write them), top first, at
 * most `maxFrames` of them. Such a stack has no header: each line is a frame or not. A frame is a line whose first `@`
 * has no whitespace on either side and which ends with `<source>:<line>:<column>`. Any other line, and every other part
 * of a frame (function names, file names, URLs), is left out.
 *
 * A V8 stack is never read here: its header is written from the error's name and message when the stack is first read,
 * and both may change after it, so where its header ends cannot be told and any frame-shaped line may be the page's.
 *
 * Each character is read a bounded number of times, so the work is linear in the stack's length whatever it holds;
 * `steps` counts the characters read.
 */
export function scanStackLocations(stack: string, maxFrames = MAX_STACK_FRAMES): { locations: StackLocation[]; steps: number } {
  const locations: StackLocation[] = [];
  let steps = 0;
  const step = (): void => {
    steps += 1;
  };
  let lineStart = 0;
  // The state of the current line.
  let framed = false;
  let signed = false;
  let blankBefore = false;
  for (let index = 0; index <= stack.length && locations.length < maxFrames; index += 1) {
    step();
    const code = index < stack.length ? stack.charCodeAt(index) : NEWLINE;
    if (code === NEWLINE) {
      const location = framed ? frameLocation(stack, lineStart, index, step) : null;
      if (location) locations.push(location);
      lineStart = index + 1;
      framed = false;
      signed = false;
      blankBefore = false;
      continue;
    }
    if (signed) continue;
    if (code !== AT_SIGN) {
      blankBefore = isBlank(code);
      continue;
    }
    // The line's first `@`, read here once with the character after it.
    signed = true;
    step();
    const next = index + 1 < stack.length ? stack.charCodeAt(index + 1) : NEWLINE;
    framed = !blankBefore && !isBlank(next) && next !== NEWLINE && next !== CARRIAGE_RETURN;
  }
  return { locations, steps };
}

const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isLocationNumber = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < 10 ** MAX_DIGITS;

/**
 * A console call as the v1 attachment holds it: its level and one placeholder per argument. catchfn (0.2.0 and later)
 * records only the call's level and argument count (a v2 event), never an argument, so no argument is read here
 * either. A v1 console event has no field for a source location, so none is kept.
 */
function maskConsole(
  event: ConsoleEvidenceEvent, seq: number, timestamp: number,
): LegacyConsoleEvidenceEvent | typeof OMITTED | null {
  const { level, argumentCount } = event as Partial<Record<keyof ConsoleEvidenceEvent, unknown>>;
  if (!CONSOLE_LEVELS.has(level) || !isSeq(argumentCount)) return null;
  if (argumentCount > MAX_CONSOLE_ARGUMENTS) return OMITTED;
  const args = Array.from({ length: argumentCount }, () => MASKED);
  return { schemaVersion: 1, kind: "console", seq, timestamp, level: level as ConsoleEvidenceEvent["level"], args };
}

function maskError(event: ErrorEvidenceEvent, seq: number, timestamp: number, style: StackStyle | null): ErrorEvidenceEvent | null {
  const source = event.source;
  if (!ERROR_SOURCES.has(source)) return null;
  // Each field is read once, and the event is built only from fixed values and verified numbers: no field the page
  // controls is copied, so none can stand in for another.
  const { name, stack, filename, lineno, colno, value } = event as Partial<Record<keyof ErrorEvidenceEvent, unknown>>;
  const masked: ErrorEvidenceEvent = { schemaVersion: 1, kind: "error", seq, timestamp, source, message: MASKED };
  if (name !== undefined) masked.name = MASKED;
  if (typeof stack === "string") {
    // Only an at-sign stack is read: it has no header, so each of its lines is a frame or not. A V8 stack, and one
    // written in an unknown style, is masked whole (see scanStackLocations). The error event's `lineno` and `colno`
    // still tell where an uncaught error was thrown.
    // Only each frame's numbers are kept, never its function name, file name or URL.
    const locations = style === "at-sign" ? scanStackLocations(stack).locations : [];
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
 * count becomes that many placeholders, or {@link OMITTED} when that many could never fit in the attachment. Any other
 * kind, and an event whose fixed fields are not what catchfn records, is left out. A stack keeps its frames' locations only when `style` (this engine's by default) is `"at-sign"`, and is
 * masked whole otherwise. Never throws.
 */
export function maskEvidenceEvent(
  event: EvidenceEvent, style: StackStyle | null = engineStackStyle(),
): MaskedEvidenceEvent | typeof OMITTED | null {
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
