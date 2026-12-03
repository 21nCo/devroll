import { ConsoleCollector, validateEvidenceEvent, type CollectWindow, type EvidenceEvent } from "catchfn";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MASKED, MAX_CONSOLE_ARGUMENTS, OMITTED, engineStackStyle, maskEvidenceEvent, resetEngineStackStyle, scanStackLocations,
  type MaskedEvidenceEvent,
} from "./mask.js";
import { encodeEvidence, EvidenceRecorder, MAX_EVIDENCE_BYTES, type EvidenceFile, type EvidenceSource } from "./recorder.js";

// Synthetic markers, built at runtime: none of them may appear anywhere in a masked event or a serialized attachment.
const marker = (name: string): string => ["synthetic", name, "marker"].join("-");
/** User info for a URL, built at runtime so no committed literal looks like a credential. */
const userInfo = [marker("user"), marker("password")].join(":");

const ANCHOR = Date.parse("2026-11-28T10:00:00.000Z");
let seq = 0;

function fixedSource(events: readonly EvidenceEvent[]): EvidenceSource {
  return {
    start() {},
    stop() {},
    collect: ({ since = -Infinity, until = Infinity }: CollectWindow) =>
      events.filter((event) => event.timestamp >= since && event.timestamp <= until),
  };
}

const errorEvent = (fields: Record<string, unknown>): EvidenceEvent =>
  ({ schemaVersion: 1, kind: "error", seq: seq++, timestamp: ANCHOR, source: "error", message: marker("message"), ...fields }) as EvidenceEvent;

/**
 * The serialized attachment of a comment sent at {@link ANCHOR} with `events`, and the text of its events without their
 * times and capture order, which hold digits of their own.
 */
async function attachment(events: readonly EvidenceEvent[]): Promise<{ text: string; file: EvidenceFile }> {
  const recorder = new EvidenceRecorder({ sources: () => [fixedSource(events)], now: () => ANCHOR });
  recorder.acquire();
  const file = JSON.parse(await recorder.snapshot(ANCHOR).file.text()) as EvidenceFile;
  return { text: untimed(file.events), file };
}

/** `event` without its time and capture order. */
const withoutTimes = (event: EvidenceEvent): Record<string, unknown> =>
  Object.fromEntries(Object.entries(event).filter(([key]) => key !== "seq" && key !== "timestamp"));

const untimed = (events: readonly EvidenceEvent[]): string => JSON.stringify(events.map(withoutTimes));

/** {@link maskEvidenceEvent} of an event it never leaves out as {@link OMITTED}. */
function maskOne(event: EvidenceEvent, style?: Parameters<typeof maskEvidenceEvent>[1]): MaskedEvidenceEvent | null {
  const masked = maskEvidenceEvent(event, style);
  if (masked === OMITTED) throw new Error("omitted");
  return masked;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("console evidence", () => {
  it("keeps each console call's level, time and argument count, every argument masked whole, whatever it holds", async () => {
    // Silenced before the collector wraps the console, so the calls below print nothing.
    for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    const collector = new ConsoleCollector(50);
    const recorder = new EvidenceRecorder({ sources: () => [collector] });
    const release = recorder.acquire();
    const at = Date.now();
    const failure = new Error(marker("error-message"));
    failure.stack = `Error: ${marker("error-message")}\n    at load (http://${userInfo}@localhost:5173/${marker("path")}.js:12:34)`;
    try {
      console.log(marker("plain"));
      console.info(`%s signed in with %o (%d)`, marker("format-arg"), { [marker("key")]: marker("value") }, 424242);
      console.warn({ outer: { inner: [marker("nested"), { deep: marker("deeper") }] } });
      console.error(failure, null, true, 987654, Symbol(marker("symbol")), () => marker("function"), new Map([[marker("map"), 1]]));
      console.debug(`${marker("format")} %c styled`, "color: red");
    } finally {
      release();
    }
    const snapshot = recorder.snapshot(at);
    const serialized = await snapshot.file.text();
    const events = (JSON.parse(serialized) as EvidenceFile).events;
    const text = untimed(events);

    expect(events.map((event) => event.kind === "console" && [event.level, event.args])).toEqual([
      ["log", [MASKED]],
      ["info", [MASKED, MASKED, MASKED, MASKED]],
      ["warn", [MASKED]],
      ["error", Array(7).fill(MASKED)],
      ["debug", [MASKED, MASKED]],
    ]);
    for (const event of events) {
      expect(validateEvidenceEvent(event)).toEqual([]);
      expect(Object.keys(event).sort()).toEqual(["args", "kind", "level", "schemaVersion", "seq", "timestamp"]);
    }
    expect(snapshot.window.eventCount).toBe(5);
    // No argument survives in any form: no marker, no number, no format directive, no stack, file or URL.
    expect(text).not.toMatch(/synthetic|424242|987654|signed in|%[sodc]|color|styled|localhost|\.js|12|34|true|null/);
    expect(serialized).not.toMatch(/synthetic|signed in|styled|localhost/);
  });

  it("reads no argument: a getter, toJSON or proxy trap of a logged value never runs", async () => {
    for (const level of ["log", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    let reads = 0;
    const read = (): string => {
      reads += 1;
      return marker("getter");
    };
    const watched = { get secret() { return read(); }, toJSON: read, toString: read, valueOf: read };
    const proxied = new Proxy({}, { get: read, has: () => (read(), false), ownKeys: () => (read(), []), getOwnPropertyDescriptor: () => (read(), undefined) });
    const recorder = new EvidenceRecorder({ sources: () => [new ConsoleCollector(50)] });
    const release = recorder.acquire();
    const at = Date.now();
    try {
      console.log(watched, proxied, [watched]);
      console.error("%o", proxied);
    } finally {
      release();
    }
    const serialized = await recorder.snapshot(at).file.text();

    expect(reads).toBe(0);
    expect((JSON.parse(serialized) as EvidenceFile).events.map((event) => event.kind === "console" && event.args.length)).toEqual([3, 2]);
    expect(serialized).not.toContain("synthetic");
  });

  it("is left out when its fixed fields are not what catchfn records", () => {
    const base = { schemaVersion: 2, kind: "console", seq: 1, timestamp: ANCHOR, level: "log", argumentCount: 2, source: "console" };
    for (const broken of [
      { ...base, level: marker("level") },
      { ...base, seq: -1 },
      { ...base, seq: 1.5 },
      { ...base, timestamp: String(ANCHOR) },
      { ...base, argumentCount: -1 },
      { ...base, argumentCount: 1.5 },
      { ...base, argumentCount: "2" },
      { ...base, argumentCount: undefined },
      // An older console event, which carries its arguments: catchfn no longer records one.
      { schemaVersion: 1, kind: "console", seq: 1, timestamp: ANCHOR, level: "log", args: [marker("arg")] },
    ]) {
      expect(maskEvidenceEvent(broken as EvidenceEvent)).toBeNull();
    }
    const v1 = { schemaVersion: 1, kind: "console", seq: 1, timestamp: ANCHOR, level: "log" };
    expect(maskEvidenceEvent(base as EvidenceEvent)).toEqual({ ...v1, args: [MASKED, MASKED] });
    expect(maskEvidenceEvent({ ...base, argumentCount: 0 } as EvidenceEvent)).toEqual({ ...v1, args: [] });
    // A source location given with a console call has no place in a v1 console event: it is left out.
    expect(maskEvidenceEvent({ ...base, lineno: 3, colno: 4 } as EvidenceEvent)).toEqual({ ...v1, args: [MASKED, MASKED] });
  });

  it("keeps one placeholder per argument, however many, through the real collector", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const recorder = new EvidenceRecorder({ sources: () => [new ConsoleCollector(50)] });
    const release = recorder.acquire();
    const at = Date.now();
    try {
      console.log(...Array.from({ length: 201 }, (_, index) => `${marker("arg")}-${index}`));
      console.log(...Array.from({ length: 450 }, () => ({ [marker("key")]: marker("value") })));
    } finally {
      release();
    }
    const snapshot = recorder.snapshot(at);
    const serialized = await snapshot.file.text();
    const file = JSON.parse(serialized) as EvidenceFile;

    expect(file.events.map((event) => event.kind === "console" && event.args)).toEqual([Array(201).fill(MASKED), Array(450).fill(MASKED)]);
    expect(file.omittedEvents).toBe(0);
    expect(snapshot.window.eventCount).toBe(2);
    expect(serialized).not.toContain("synthetic");
  });

  it("leaves out whole, and counts as omitted, a call with more arguments than the attachment could hold", async () => {
    const base = { schemaVersion: 2, kind: "console", seq: Number.MAX_SAFE_INTEGER, timestamp: ANCHOR, level: "debug", source: "console" };
    const largest = maskEvidenceEvent({ ...base, argumentCount: MAX_CONSOLE_ARGUMENTS } as EvidenceEvent) as MaskedEvidenceEvent;
    expect(largest).toMatchObject({ kind: "console", args: expect.any(Array) });
    expect(largest.kind === "console" && largest.args.length).toBe(MAX_CONSOLE_ARGUMENTS);
    // The largest call kept fits in an attachment on its own, so keeping it never pushes every other event out.
    const alone = encodeEvidence([largest], { start: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER }, MAX_EVIDENCE_BYTES, 2 ** 31);
    expect(alone.eventCount).toBe(1);
    expect(new TextEncoder().encode(alone.text).byteLength).toBeLessThanOrEqual(MAX_EVIDENCE_BYTES);
    for (const argumentCount of [MAX_CONSOLE_ARGUMENTS + 1, 1_000_000, Number.MAX_SAFE_INTEGER]) {
      expect(maskEvidenceEvent({ ...base, argumentCount } as EvidenceEvent)).toBe(OMITTED);
    }

    const kept = { ...base, seq: 1, level: "log", argumentCount: 2 };
    const tooMany = { ...base, seq: 2, argumentCount: MAX_CONSOLE_ARGUMENTS + 1 };
    const outside = { ...tooMany, seq: 3, timestamp: ANCHOR - 10 * 60 * 1000 };
    const recorder = new EvidenceRecorder({ sources: () => [fixedSource([kept, tooMany, outside] as EvidenceEvent[])], now: () => ANCHOR });
    recorder.acquire();
    const snapshot = recorder.snapshot(ANCHOR);
    const file = JSON.parse(await snapshot.file.text()) as EvidenceFile;

    expect(file.events).toEqual([{ schemaVersion: 1, kind: "console", seq: 1, timestamp: ANCHOR, level: "log", args: [MASKED, MASKED] }]);
    expect(file.omittedEvents).toBe(1);
    expect(snapshot.window.eventCount).toBe(1);
    expect(recorder.events(ANCHOR - 1000, ANCHOR + 1000)).toHaveLength(1);
  });
});

describe("error evidence", () => {
  it("masks every V8 stack whole, for both sources, keeping the error event's numeric lineno and colno", async () => {
    const url = `http://${userInfo}@${marker("host")}.test/${marker("path")}/app.js?${marker("query")}=1#${marker("fragment")}`;
    const stack = [
      `TypeError: ${marker("message")}`,
      `    at render (${url}:12:34)`,
      `    at http://localhost:5173/src/${marker("extensionless")}:3:7`,
      `    at load (/srv/${marker("app")}/src/component:45:6)\r`,
      `    at async Promise.all (index 0)`,
      `    at eval (eval at run (${url}:1:2), <anonymous>:9:10)`,
      `    at new ${marker("constructor")} (${url}:8:15)`,
      `${marker("at-sign")}@${url}:5:6`,
    ].join("\n");
    const rejected = errorEvent({ source: "unhandledrejection", name: "TypeError", stack });
    const uncaught = errorEvent({ name: "TypeError", message: `Uncaught TypeError: ${marker("message")}`, stack, filename: url, lineno: 12, colno: 34 });
    const { text, file } = await attachment([rejected, uncaught]);

    expect(engineStackStyle()).not.toBe("at-sign");
    expect(file.events).toEqual([{
      schemaVersion: 1, kind: "error", seq: rejected.seq, timestamp: ANCHOR, source: "unhandledrejection", message: MASKED, name: MASKED, stack: MASKED,
    }, {
      schemaVersion: 1, kind: "error", seq: uncaught.seq, timestamp: ANCHOR, source: "error",
      message: MASKED, name: MASKED, filename: MASKED, lineno: 12, colno: 34, stack: MASKED,
    }]);
    for (const event of file.events) expect(validateEvidenceEvent(event)).toEqual([]);
    expect(text).not.toMatch(/synthetic|TypeError|http|localhost|srv|app\.js|component|render|eval|index 0|@|:3:7|45|8:15|5:6|9:10/);
  });

  it("keeps verified numeric locations of SpiderMonkey and JavaScriptCore frames for both sources, and no stack text, source name or URL", () => {
    const url = `http://${userInfo}@${marker("host")}.test/${marker("path")}/app.js?${marker("query")}=1#${marker("fragment")}`;
    const stack = [
      `${marker("function")}@${url}:8:15`,
      `@http://localhost:5173/${marker("anonymous")}:20:1`,
      `global code@http://localhost/${marker("safari")}:1:2`,
      `${marker("extensionless")}@/srv/${marker("app")}/src/component:45:6\r`,
      `forEach@[native code]`,
      // V8's shape is not a frame here, nor a location in parentheses.
      `    at ${marker("v8")} (${url}:30:40)`,
      `${marker("parenthesized")}@(${url}:50:60)`,
      // Nor an at sign with whitespace beside it, wherever it is on the line.
      `not a frame: ${marker("word")}@ x:70:80`,
      `${marker("spaced")} @x:90:91`,
      `@ x:92:93`,
    ].join("\n");
    const kept = ["8:15", "20:1", "1:2", "45:6"].map((location) => `${MASKED}:${location}`).join("\n");
    const rejected = maskOne(errorEvent({ source: "unhandledrejection", name: "Error", stack }), "at-sign");
    const uncaught = maskOne(errorEvent({ name: "Error", stack, filename: url, lineno: 8, colno: 15 }), "at-sign");

    expect(rejected).toMatchObject({ stack: kept });
    expect(uncaught).toMatchObject({ stack: kept, filename: MASKED, lineno: 8, colno: 15 });
    for (const event of [rejected, uncaught]) {
      expect(validateEvidenceEvent(event!)).toEqual([]);
      expect(JSON.stringify(withoutTimes(event!))).not.toMatch(/synthetic|http|localhost|native|srv|component|30|40|50|60|70|80|90|91|92|93|@/);
    }
    // A stack is masked whole when the engine's style is unknown.
    expect(maskOne(errorEvent({ stack }), null)).toMatchObject({ stack: MASKED });
  });

  it("keeps the locations of an at-sign stack as catchfn records it, whose URLs it has replaced with their locations", () => {
    const stack = [
      "render@[REDACTED_URL]",
      "@[REDACTED_URL]",
      `load@/srv/${marker("app")}/src/component:45:6`,
      `${marker("bundled")}@src/main:7:8`,
    ].join("\n");
    const masked = maskOne(errorEvent({ source: "unhandledrejection", name: "Error", stack }), "at-sign");

    expect(masked).toMatchObject({ stack: `${MASKED}:45:6\n${MASKED}:7:8` });
    expect(JSON.stringify(withoutTimes(masked!))).not.toMatch(/synthetic|REDACTED|srv|src|render/);
    // With only URL frames, nothing is left: masked whole.
    expect(maskOne(errorEvent({ stack: "render@[REDACTED_URL]\n@[REDACTED_URL]" }), "at-sign")).toMatchObject({ stack: MASKED });
  });

  it("keeps no number of a V8 stack, however its header was written or its name and message changed after it", () => {
    const planted = `    at ${marker("leak")} (x:7654321:8765432)`;
    const frame = `    at ${marker("frame")} (x:1:2)`;
    const rejection = (name: unknown, message: unknown, stack: unknown): EvidenceEvent =>
      errorEvent({ source: "unhandledrejection", name, message, stack });
    // The stack is written when it is first read; the message or name is shortened after it, to a line prefix of the
    // header it was written from, so the stack is byte-identical to a genuine one with the shortened fields.
    const shortened = new Error(`ctx\n${planted}`);
    void shortened.stack;
    shortened.message = "ctx";
    const renamed = new Error("ctx");
    renamed.name = `Error\n${planted}`;
    void renamed.stack;
    renamed.name = "Error";
    const limit = Error.stackTraceLimit;
    let bare: Error;
    try {
      // No frames at all: the stack is its header alone.
      Error.stackTraceLimit = 0;
      bare = new Error(`contact ${marker("user")}@example.test:7654321:8765432`);
    } finally {
      Error.stackTraceLimit = limit;
    }
    const twoLines = `Error: other\n${planted}\n${frame}`;
    const events = [
      rejection(shortened.name, shortened.message, shortened.stack),
      rejection(renamed.name, renamed.message, renamed.stack),
      rejection(bare.name, bare.message, bare.stack),
      rejection({ toString: () => `Error\n${planted}` }, "ctx", twoLines),
      rejection("Error", "other", twoLines),
      rejection("Error", `other\n${planted}`, twoLines),
      errorEvent({ name: "Error", message: "Uncaught Error: other", stack: twoLines, lineno: 1, colno: 2 }),
      errorEvent({ name: "Error", message: `Uncaught ${String(bare.stack)}`, stack: bare.stack }),
    ];
    const masked = events.map((event) => maskOne(event, "v8"));

    expect(String(shortened.stack).startsWith(`Error: ctx\n${planted}\n`)).toBe(true);
    expect(String(renamed.stack).startsWith(`Error\n${planted}: ctx\n`)).toBe(true);
    expect(masked.map((event) => event && "stack" in event && event.stack)).toEqual(events.map(() => MASKED));
    expect(masked[6]).toMatchObject({ lineno: 1, colno: 2 });
    expect(JSON.stringify(masked.map((event) => withoutTimes(event!)))).not.toMatch(/765432|876543|synthetic|example|@/);
  });

  it("keeps no text of a malformed location: a stack with no recognized frame is masked whole, other numbers left out", async () => {
    const stack = [
      `${marker("letters")}@x:12a:3`,
      `${marker("long-line")}@x:1234567890:5`,
      `${marker("long-column")}@x:5:1234567890`,
      `${marker("empty-line")}@x::5`,
      `@:13:24`,
      `${marker("unnamed")}@(:13:25`,
      `${marker("no-column")}@x:14:`,
      `${marker("one-number")}@x:15`,
      `${marker("text")} 16:26`,
      `${marker("trailing")}@x:17:27 ${marker("after")}`,
      `${marker("closed")}@x:20:30)`,
      `${marker("closed-before")}@x):21:31`,
      `${marker("no-source")}@`,
      `    at ${marker("v8")} (x:22:32)`,
      `${marker("spaced")} @ x:23:33`,
    ].join("\n");
    const { text, file } = await attachment([
      errorEvent({ source: "unhandledrejection", name: "Error", stack, filename: marker("filename"), lineno: -1, colno: 1.5 }),
      errorEvent({ stack: "", lineno: "12", colno: Number.NaN }),
      errorEvent({ stack, lineno: 10 ** 9, colno: 2 ** 53 }),
    ]);
    const atSign = [
      errorEvent({ source: "unhandledrejection", name: "Error", stack, filename: marker("filename"), lineno: -1, colno: 1.5 }),
      errorEvent({ stack: "", lineno: "12", colno: Number.NaN }),
    ].map((event) => withoutTimes(maskOne(event, "at-sign")!));

    const expected = [
      { schemaVersion: 1, kind: "error", source: "unhandledrejection", message: MASKED, name: MASKED, stack: MASKED, filename: MASKED },
      { schemaVersion: 1, kind: "error", source: "error", message: MASKED, stack: MASKED },
    ];
    expect(atSign).toEqual(expected);
    expect(file.events.map(withoutTimes)).toEqual([...expected, { schemaVersion: 1, kind: "error", source: "error", message: MASKED, stack: MASKED }]);
    expect(`${text}${JSON.stringify(atSign)}`).not.toMatch(/synthetic|x:|12a|1234567890|\d:\d/);
  });

  it("is built only from fixed values: keys of a thrown value or rejection reason never stand in for the event's own", async () => {
    // A rejected promise whose reason is an object with the event's own field names, serialized as catchfn does.
    const reason = {
      kind: "network", source: "error", seq: 0, timestamp: 0, schemaVersion: 2, message: marker("reason-message"),
      name: marker("reason-name"), stack: `    at ${marker("reason")} (x:999:999)`, filename: marker("reason-filename"),
      lineno: 999, colno: 999, url: marker("reason-url"), args: [marker("reason-arg")],
    };
    const rejection = errorEvent({ source: "unhandledrejection", message: JSON.stringify(reason), value: reason });
    // A synchronous error, and one whose event carries extra fields only a broken collector could add.
    const thrown = errorEvent({
      name: "RangeError", message: `Uncaught RangeError: ${marker("message")}`,
      stack: `RangeError: ${marker("message")}\n    at run (http://localhost:5173/main.ts:4:9)`,
      filename: "http://localhost:5173/main.ts", lineno: 4, colno: 9,
    });
    const padded = errorEvent({ url: marker("url"), level: "error", args: [marker("arg")], extra: marker("extra"), value: [marker("value")] });
    const { text, file } = await attachment([rejection, thrown, padded]);

    expect(file.events).toEqual([
      { schemaVersion: 1, kind: "error", seq: rejection.seq, timestamp: ANCHOR, source: "unhandledrejection", message: MASKED, value: MASKED },
      {
        schemaVersion: 1, kind: "error", seq: thrown.seq, timestamp: ANCHOR, source: "error", message: MASKED, name: MASKED,
        stack: MASKED, filename: MASKED, lineno: 4, colno: 9,
      },
      { schemaVersion: 1, kind: "error", seq: padded.seq, timestamp: ANCHOR, source: "error", message: MASKED, value: MASKED },
    ]);
    for (const event of file.events) expect(validateEvidenceEvent(event)).toEqual([]);
    expect(text).not.toMatch(/synthetic|999|network|RangeError|main\.ts|localhost/);
  });

  it("is left out when its source is unknown or reading it throws, and so is any kind but console, error, network and WebSocket", () => {
    expect(maskOne(errorEvent({ source: marker("source") }))).toBeNull();
    const throwing = new Proxy(errorEvent({}), {
      get: (target, key) => {
        if (key === "stack") throw new Error(marker("getter"));
        return Reflect.get(target, key) as unknown;
      },
    });
    expect(maskOne(throwing)).toBeNull();
    const breadcrumb = { schemaVersion: 1, kind: "breadcrumb", seq: 1, timestamp: ANCHOR, type: "custom", message: marker("breadcrumb") };
    expect(maskOne(breadcrumb as EvidenceEvent)).toBeNull();
    const network = { schemaVersion: 1, kind: "network", seq: 2, timestamp: ANCHOR, transport: "fetch", method: "GET", url: "/api", status: 500 };
    expect(maskOne(network as EvidenceEvent)).toBe(network);
  });
});

describe("scanStackLocations", () => {
  /** Characters read per character of input, at most: one forward pass, plus a bounded look back from each line end. */
  const LINEAR_BOUND = 4;
  const malformed: Record<string, (size: number) => string> = {
    "one long frame-like line with no end": (size) => `x@${"1:".repeat(size / 2)}`,
    "colons and digits after an @": (size) => `@${":1".repeat(size / 2)}`,
    "frames whose numbers are too long": (size) => `x@y:${"9".repeat(20)}:${"9".repeat(20)}\n`.repeat(size / 50),
    "V8 frames and parentheses": (size) => "    at x (y:1:2\n    at y:3:4)\n    at ((((:5:6))))\n".repeat(size / 50),
    "one line of closing parentheses": (size) => `x@y${"):1:2".repeat(size / 5)}`,
    "at signs with whitespace beside them": (size) => "x @ y:1:2\n".repeat(size / 10),
    "many at signs on one line": (size) => `x@${"@:1:2".repeat(size / 5)}`,
    "lines of only digits and colons": (size) => "@1:2:3:4:5:6:7:8:9:0\n".repeat(size / 20),
    "blank lines": (size) => "\n".repeat(size),
    "whitespace with no frame": (size) => " ".repeat(size),
    "short valid frames": (size) => "x@y:1:2\n@x:1:2\n".repeat(size / 20),
  };

  for (const [name, build] of Object.entries(malformed)) {
    it(`reads ${name} in linear work as it grows`, () => {
      const steps = [1_000, 10_000, 100_000].map((size) => {
        const stack = build(size);
        const result = scanStackLocations(stack, Infinity);
        expect(result.steps).toBeLessThanOrEqual(LINEAR_BOUND * (stack.length + 1));
        return result.steps / (stack.length + 1);
      });
      // The work per character stays the same as the input grows a hundredfold.
      expect(Math.max(...steps) / Math.min(...steps)).toBeLessThan(1.1);
    });
  }

  it("reads only at-sign frames", () => {
    const stack = "Error: a@x:1:2\n    at b (x:3:4)\n@x:5:6\n    at x:7:8\nc@d:9:10\ne@(f:11:12)";
    expect(scanStackLocations(stack).locations).toEqual([{ line: 1, column: 2 }, { line: 5, column: 6 }, { line: 9, column: 10 }]);
  });

  it("stops at the frame limit", () => {
    expect(scanStackLocations("@x:1:2\n".repeat(200)).locations).toHaveLength(50);
  });
});

describe("engineStackStyle", () => {
  // Node installs its own stack formatter; each test starts from none, as in a browser, and puts it back after.
  const nodeFormatter = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  const removeFormatters = (): void => {
    Reflect.deleteProperty(Error, "prepareStackTrace");
    Reflect.deleteProperty(Function.prototype, "prepareStackTrace");
  };
  /** A rejection whose stack V8 writes natively, with a message line shaped like an at-sign frame. */
  const leak = (): EvidenceEvent =>
    errorEvent({ source: "unhandledrejection", name: "Error", message: "ctx", stack: new Error("ctx\nleak@x:1234:5678").stack });

  afterEach(() => {
    removeFormatters();
    if (nodeFormatter) Object.defineProperty(Error, "prepareStackTrace", nodeFormatter);
    resetEngineStackStyle();
  });

  it("recognizes V8 from a stack it writes with no formatter installed, which is masked whole", () => {
    removeFormatters();
    resetEngineStackStyle();
    expect(engineStackStyle()).toBe("v8");
    expect(maskOne(leak())).toMatchObject({ stack: MASKED });
  });

  it.each([
    { when: "before", installedBeforeProbe: true, expectedReads: 0 },
    { when: "during", installedBeforeProbe: false, expectedReads: 1 },
  ])("fails closed when a formatter is installed $when probing", ({ installedBeforeProbe, expectedReads }) => {
    let constructions = 0;
    let stackReads = 0;
    class ProbeError {
      constructor() {
        constructions += 1;
      }

      get stack(): string {
        stackReads += 1;
        installFormatter();
        return "probe@fixture.js:1:2";
      }
    }
    const installFormatter = (): void => {
      Object.defineProperty(ProbeError, "prepareStackTrace", { configurable: true, value: () => "fixture stack" });
    };

    if (installedBeforeProbe) installFormatter();
    resetEngineStackStyle();
    vi.stubGlobal("Error", ProbeError);
    let style: ReturnType<typeof engineStackStyle>;
    try {
      style = engineStackStyle();
    } finally {
      vi.unstubAllGlobals();
    }

    expect(style).toBeNull();
    expect(constructions).toBe(expectedReads);
    expect(stackReads).toBe(expectedReads);
  });

  const formatters: Record<string, () => void> = {
    "an empty stack": () => {
      Object.defineProperty(Error, "prepareStackTrace", { configurable: true, writable: true, value: () => "" });
    },
    "a stack that is not a string": () => {
      Object.defineProperty(Error, "prepareStackTrace", { configurable: true, writable: true, value: () => 42 });
    },
    "a stack of one at-sign frame": () => {
      Object.defineProperty(Error, "prepareStackTrace", { configurable: true, writable: true, value: () => "leak@x:1:2" });
    },
    "a getter that removes itself once read": () => {
      Object.defineProperty(Error, "prepareStackTrace", {
        configurable: true,
        get() {
          Reflect.deleteProperty(Error, "prepareStackTrace");
          return () => "leak@x:1:2";
        },
      });
    },
    "an inherited formatter": () => {
      Object.defineProperty(Function.prototype, "prepareStackTrace", { configurable: true, writable: true, value: () => "leak@x:1:2" });
    },
  };

  for (const [name, install] of Object.entries(formatters)) {
    it(`fails closed with a formatter for ${name} at probe time, and an at-sign line of a native V8 stack is masked`, () => {
      removeFormatters();
      install();
      resetEngineStackStyle();
      expect(engineStackStyle()).toBeNull();
      // The native formatter is back, and the style stays unknown: the page's at-sign message line keeps no number.
      removeFormatters();
      const event = leak();
      expect((event as { stack: string }).stack).toContain("leak@x:1234:5678");
      expect(engineStackStyle()).toBeNull();
      expect(maskOne(event)).toMatchObject({ stack: MASKED });
    });
  }

  it("fails closed whenever Error has a prepareStackTrace property, even one holding undefined", () => {
    removeFormatters();
    Object.defineProperty(Error, "prepareStackTrace", { configurable: true, writable: true, value: undefined });
    resetEngineStackStyle();
    expect(engineStackStyle()).toBeNull();
  });
});
