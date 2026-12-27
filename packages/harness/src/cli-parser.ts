import { boundedRecord, MAX_RECORD_BYTES, RecordOverflow, type CliEvent, type RecordResult } from "./cli-records.js";
import { assertKind } from "./cli-version.js";
import { HarnessError } from "./errors.js";
import type { ProcessExit } from "./process.js";
import type { KnownAgentKind as Kind } from "./types.js";
import { asRecord, parseJsonLine } from "./values.js";

export type Limits = Readonly<{
  lineBytes: number;
  eventBytes: number;
  queueBytes: number;
  queueEvents: number;
  stateBytes: number;
}>;
export type Result = {
  status: "completed" | "failed" | "cancelled" | "unknown";
  reason: "ok" | "aborted" | "protocol" | "missing-result" | "reported-failure" | "exit" | "overflow" | "owner-unknown";
  exit: ProcessExit | null;
};
export type Parser = {
  push(chunk: Uint8Array): void;
  finish(exit: ProcessExit, aborted?: boolean): Result;
  readonly failure: "protocol" | "overflow" | null;
};

const DEFAULT_LIMITS: Limits = {
  lineBytes: MAX_RECORD_BYTES,
  eventBytes: MAX_RECORD_BYTES,
  queueBytes: 2 * MAX_RECORD_BYTES,
  queueEvents: 512,
  stateBytes: 2 * MAX_RECORD_BYTES,
};

function invalidLimits(): never {
  throw new HarnessError("HARNESSFN_INVALID_OPTION", "Invalid CLI resource limits.");
}

export function checkedLimits(overrides: Partial<Limits> = {}): Limits {
  if (!asRecord(overrides)) invalidLimits();
  for (const [name, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(DEFAULT_LIMITS, name) || typeof value !== "number" || !Number.isSafeInteger(value) ||
        value < 1 || value > DEFAULT_LIMITS[name as keyof Limits]) invalidLimits();
  }
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  if (limits.lineBytes > limits.stateBytes || limits.eventBytes > limits.stateBytes ||
      limits.eventBytes > limits.queueBytes) invalidLimits();
  return limits;
}

export function createCliParser(options: { kind: Kind; limits?: Partial<Limits>; emit: (event: CliEvent) => boolean }): Parser {
  assertKind(options?.kind);
  const { kind, emit } = options;
  if (typeof emit !== "function") throw new HarnessError("HARNESSFN_INVALID_OPTION", "CLI parser requires an event sink.");
  const { lineBytes, eventBytes, stateBytes } = checkedLimits(options.limits);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let line = new Uint8Array(Math.min(4096, lineBytes));
  let length = 0;
  let carriageReturn = false;
  let terminal: RecordResult["terminal"] = null;
  let failure: Parser["failure"] = null;
  let result: Result | null = null;
  let busy = false;

  function flush(cancelled = false): void {
    let decoded: string;
    try {
      decoded = decoder.decode(line.subarray(0, length));
    } catch {
      // Cancellation can cut the final line in the middle of a UTF-8 code point.
      if (!cancelled) failure = "protocol";
      return;
    }
    length = 0;
    const record = parseJsonLine(decoded);
    if (cancelled && !record) return;
    let mapped: RecordResult;
    try {
      mapped = boundedRecord(kind, record, eventBytes, stateBytes);
    } catch (error) {
      failure = error instanceof RecordOverflow ? "overflow" : "protocol";
      return;
    }
    if (mapped.terminal !== null) {
      if (terminal !== null) {
        failure = "protocol";
        return;
      }
      terminal = mapped.terminal;
    }
    for (const event of mapped.events) {
      try {
        if (emit(event) === true) continue;
      } catch {
        // An unavailable sink cannot accept more data, even if the CLI subsequently exits cleanly.
      }
      failure = "overflow";
      return;
    }
  }

  function append(bytes: Uint8Array): void {
    const required = length + bytes.length;
    if (required > lineBytes) {
      failure = "overflow";
      return;
    }
    if (required > line.length) {
      const grown = new Uint8Array(Math.min(lineBytes, Math.max(required, line.length * 2)));
      grown.set(line);
      line = grown;
    }
    line.set(bytes, length);
    length = required;
  }

  function outcome(exit: ProcessExit, aborted: boolean): Result {
    if (failure) return { status: "failed", reason: failure, exit };
    if (aborted) return { status: "cancelled", reason: "aborted", exit };
    if (terminal === "failure") return { status: "failed", reason: "reported-failure", exit };
    if (exit.error || exit.signal || exit.code !== 0) return { status: "failed", reason: "exit", exit };
    if (!terminal) return { status: "failed", reason: "missing-result", exit };
    return { status: "completed", reason: "ok", exit };
  }

  return {
    get failure() { return failure; },
    push(chunk) {
      if (result || busy) throw new HarnessError("HARNESSFN_INVALID_OPTION", "CLI parser is closed or busy.");
      if (failure) return;
      if (!(chunk instanceof Uint8Array)) throw new HarnessError("HARNESSFN_INVALID_OPTION", "Expected CLI output bytes.");
      busy = true;
      try {
        let start = 0;
        while (!failure && start < chunk.length) {
          const newline = chunk.indexOf(10, start);
          const end = newline < 0 ? chunk.length : newline;
          // Hold a possible CRLF delimiter outside the line budget, even across chunks.
          if (carriageReturn && end !== start) append(Uint8Array.of(13));
          if (failure) break;
          const cr = end > start && chunk[end - 1] === 13;
          append(chunk.subarray(start, cr ? end - 1 : end));
          carriageReturn = cr && newline < 0;
          if (failure || newline < 0) break;
          flush();
          start = newline + 1;
        }
      } finally {
        busy = false;
      }
    },
    finish(exit, aborted = false) {
      if (result) return result;
      if (busy) throw new HarnessError("HARNESSFN_INVALID_OPTION", "CLI parser is busy.");
      busy = true;
      if (!failure && carriageReturn) append(Uint8Array.of(13));
      if (!failure && length) flush(aborted);
      line = new Uint8Array(0);
      result = outcome(exit, aborted);
      busy = false;
      return result;
    },
  };
}
