import { ConsoleCollector, validateEvidenceEvent, type CollectWindow, type EvidenceEvent } from "catchfn";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MASKED, MAX_ARGUMENTS, engineStackStyle, maskEvidenceEvent, scanStackLocations, type StackShape } from "./mask.js";
import { EvidenceRecorder, type EvidenceFile, type EvidenceSource } from "./recorder.js";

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

  it("is left out when its fixed fields are not what catchfn records, and gets at most a fixed number of placeholders", () => {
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
    const many = maskEvidenceEvent({ ...base, argumentCount: 1_000_000 } as EvidenceEvent);
    expect(many).toEqual({ ...v1, args: Array(MAX_ARGUMENTS).fill(MASKED) });
  });
});

describe("error evidence", () => {
  it("keeps verified numeric locations of every V8 frame shape, and no stack text, source name or URL", async () => {
    const url = `http://${userInfo}@${marker("host")}.test/${marker("path")}/app.js?${marker("query")}=1#${marker("fragment")}`;
    const stack = [
      `TypeError: ${marker("message")}`,
      `    at render (${url}:12:34)`,
      `    at http://localhost:5173/src/${marker("extensionless")}:3:7`,
      `    at load (/srv/${marker("app")}/src/component:45:6)\r`,
      `    at async Promise.all (index 0)`,
      `    at eval (eval at run (${url}:1:2), <anonymous>:9:10)`,
      `    at new ${marker("constructor")} (${url}:8:15)`,
    ].join("\n");
    // A rejection records the error's own name and message, so its stack's header can be checked.
    const rejected = errorEvent({ source: "unhandledrejection", name: "TypeError", stack });
    // An uncaught error's stack is never read: its error event's numbers tell where it was thrown.
    const uncaught = errorEvent({ name: "TypeError", message: `Uncaught TypeError: ${marker("message")}`, stack, filename: url, lineno: 12, colno: 34 });
    const { text, file } = await attachment([rejected, uncaught]);

    expect(engineStackStyle()).toBe("v8");
    expect(file.events).toEqual([{
      schemaVersion: 1, kind: "error", seq: rejected.seq, timestamp: ANCHOR, source: "unhandledrejection", message: MASKED, name: MASKED,
      stack: ["12:34", "3:7", "45:6", "9:10", "8:15"].map((location) => `${MASKED}:${location}`).join("\n"),
    }, {
      schemaVersion: 1, kind: "error", seq: uncaught.seq, timestamp: ANCHOR, source: "error",
      message: MASKED, name: MASKED, filename: MASKED, lineno: 12, colno: 34, stack: MASKED,
    }]);
    for (const event of file.events) expect(validateEvidenceEvent(event)).toEqual([]);
    expect(text).not.toMatch(/synthetic|TypeError|http|localhost|srv|app\.js|component|render|eval|index 0|@/);
  });

  it("keeps verified numeric locations of SpiderMonkey and JavaScriptCore frames, and no stack text, source name or URL", () => {
    const url = `http://${userInfo}@${marker("host")}.test/${marker("path")}/app.js?${marker("query")}=1#${marker("fragment")}`;
    const stack = [
      `${marker("function")}@${url}:8:15`,
      `@http://localhost:5173/${marker("anonymous")}:20:1`,
      `global code@http://localhost/${marker("safari")}:1:2`,
      `forEach@[native code]`,
      // V8's shape is not a frame here, nor a location in parentheses.
      `    at ${marker("v8")} (${url}:30:40)`,
      `${marker("parenthesized")}@(${url}:50:60)`,
      // Nor an at sign with whitespace beside it, wherever it is on the line.
      `not a frame: ${marker("word")}@ x:70:80`,
      `${marker("spaced")} @x:90:91`,
      `@ x:92:93`,
    ].join("\n");
    const masked = maskEvidenceEvent(errorEvent({ name: "Error", stack }), "at-sign");

    expect(masked).toMatchObject({ stack: ["8:15", "20:1", "1:2"].map((location) => `${MASKED}:${location}`).join("\n") });
    expect(JSON.stringify(withoutTimes(masked!))).not.toMatch(/synthetic|http|localhost|native|30|40|50|60|70|80|90|91|92|93|@/);
    // A stack is masked whole when the engine's style is unknown.
    expect(maskEvidenceEvent(errorEvent({ stack }), null)).toMatchObject({ stack: MASKED });
  });

  it("keeps the locations of a stack as catchfn records it, whose URLs it has replaced with their locations", () => {
    const stack = [
      `Error: ${marker("message")}`,
      "    at render ([REDACTED_URL])",
      "    at [REDACTED_URL]",
      `    at load (/srv/${marker("app")}/src/component:45:6)`,
      `    at ${marker("bundled")} (src/main:7:8)`,
    ].join("\n");
    const masked = maskEvidenceEvent(errorEvent({ source: "unhandledrejection", name: "Error", stack }), "v8");

    expect(masked).toMatchObject({ stack: `${MASKED}:45:6\n${MASKED}:7:8` });
    expect(JSON.stringify(withoutTimes(masked!))).not.toMatch(/synthetic|REDACTED|srv|src|render/);
    // With only URL frames, nothing is left: masked whole.
    expect(maskEvidenceEvent(errorEvent({ source: "unhandledrejection", name: "Error", message: "x", stack: "Error: x\n    at render ([REDACTED_URL])" }), "v8"))
      .toMatchObject({ stack: MASKED });
  });

  it("keeps no number from a V8 stack's header: an error's name and message, on however many lines, are never frames", () => {
    const headerOnly = (error: Error): EvidenceEvent =>
      errorEvent({ source: "unhandledrejection", name: error.name, message: error.message, stack: error.stack });
    const limit = Error.stackTraceLimit;
    let bare: Error;
    try {
      // No frames at all: the stack is its header alone.
      Error.stackTraceLimit = 0;
      bare = new Error(`contact ${marker("user")}@example.test:7654321:8765432`);
    } finally {
      Error.stackTraceLimit = limit;
    }
    const multiline = new Error([
      `${marker("first")}@example.test:7654322:8765433`,
      `    at ${marker("written")} (x:7654323:8765434)`,
      `    at x:7654324:8765435`,
      `${marker("last")}@example.test:7654325:8765436`,
    ].join("\n"));
    const named = new Error(multiline.message);
    named.name = `Multi\n    at ${marker("name")} (x:7654326:8765437)`;
    // Recorded as an `error` event, whose message is the error event's own: "Uncaught <name>: <message>".
    const uncaught = errorEvent({ source: "error", name: "Error", message: `Uncaught ${String(bare.stack)}`, stack: bare.stack });
    const events = [headerOnly(bare), uncaught, headerOnly(multiline), headerOnly(named)];
    const masked = events.map((event) => maskEvidenceEvent(event, "v8"));

    expect(masked.slice(0, 2).map((event) => event && "stack" in event && event.stack)).toEqual([MASKED, MASKED]);
    for (const event of masked.slice(2)) {
      // The frames of this test survive, and nothing of the header.
      expect(event).toMatchObject({ stack: expect.stringMatching(/^\[Masked\]:\d+:\d+(?:\n\[Masked\]:\d+:\d+)*$/) as string });
    }
    expect(JSON.stringify(masked.map((event) => withoutTimes(event!)))).not.toMatch(/765432|876543|synthetic|example|@/);
  });

  it("masks a V8 stack whole when it does not start with the header its recorded name and message make", () => {
    const planted = `    at ${marker("leak")} (x:7654321:8765432)`;
    const frame = `    at ${marker("frame")} (x:1:2)`;
    const rejection = (name: unknown, message: unknown, stack: string): EvidenceEvent =>
      errorEvent({ source: "unhandledrejection", name, message, stack });
    // The stack is written when it is first read; the name and message are changed after it.
    const shortened = new Error(`ctx\n${planted}`);
    void shortened.stack;
    shortened.message = "ct";
    const renamed = new Error(`ctx\n${planted}`);
    void renamed.stack;
    renamed.name = "Other";
    const unnamed = new Error(`ctx\n${planted}`);
    void unnamed.stack;
    const twoLines = `Error: other\n${planted}\n${frame}`;
    const events = [
      rejection(shortened.name, shortened.message, String(shortened.stack)),
      rejection(renamed.name, renamed.message, String(renamed.stack)),
      // A name that is not a string, with line breaks of its own, says nothing of the header.
      rejection({ toString: () => `Error\n${planted}` }, "ctx", String(unnamed.stack)),
      rejection(undefined, "other", twoLines),
      rejection("Error", undefined, twoLines),
      rejection("Error", "other", `${twoLines.slice(0, 12)} ${twoLines.slice(12)}`),
      rejection("TypeError", "other", twoLines),
      // An uncaught error's message is the browser's error event message, which the page can set to the first lines of
      // the error's own: its stack is masked whole, even when its header seems to match.
      errorEvent({ name: "Error", message: "Uncaught Error: other", stack: twoLines }),
      errorEvent({ name: "Error", message: `Uncaught Error: other\n${planted}`, stack: twoLines }),
      errorEvent({ name: "Error", message: "other", stack: twoLines }),
    ];
    const masked = events.map((event) => maskEvidenceEvent(event, "v8"));

    expect(masked.map((event) => event && "stack" in event && event.stack)).toEqual(events.map(() => MASKED));
    expect(JSON.stringify(masked.map((event) => withoutTimes(event!)))).not.toMatch(/765432|876543|synthetic/);
    // The same stacks keep their frames' locations, and only theirs, when the header matches.
    expect(maskEvidenceEvent(rejection("Error", "other", twoLines), "v8")).toMatchObject({ stack: `${MASKED}:7654321:8765432\n${MASKED}:1:2` });
    expect(maskEvidenceEvent(rejection("Error", `other\n${planted}`, twoLines), "v8")).toMatchObject({ stack: `${MASKED}:1:2` });
    expect(maskEvidenceEvent(rejection("", `other\n${planted}`, `other\n${planted}\n${frame}`), "v8")).toMatchObject({ stack: `${MASKED}:1:2` });
    expect(maskEvidenceEvent(rejection("Error", "", `Error\n${frame}`), "v8")).toMatchObject({ stack: `${MASKED}:1:2` });
  });

  it("keeps no text of a malformed location: a stack with no recognized frame is masked whole, other numbers left out", async () => {
    const stack = [
      `Error: ${marker("message")} at ${marker("inline")}:11:22`,
      `    at ${marker("letters")} (x:12a:3)`,
      `    at ${marker("long-line")} (x:1234567890:5)`,
      `    at ${marker("long-column")} (x:5:1234567890)`,
      `    at ${marker("empty-line")} (x::5)`,
      `    at :13:24`,
      `    at ${marker("no-column")}:14:`,
      `    at ${marker("one-number")}:15`,
      `${marker("text")} 16:26`,
      `    at ${marker("trailing")} (x:17:27) ${marker("after")}`,
      `    at${marker("no-space")}:18:28`,
      `    at ${marker("unclosed")} (x:19:29`,
      `    at ${marker("unopened")}:20:30)`,
      `    at ${marker("closed-early")} (x:21:31) (`,
      // The closing parenthesis must end the group its own opening one starts.
      `    at ${marker("sample")} (filename):7654321:8765432)`,
      `    at ${marker("closed-twice")} (x):7654322:8765433))`,
      `    at ${marker("closed-first")} ) (x:7654324:8765435)`,
      `    at ${marker("open-inside")} ((x:7654325:8765436)`,
      `    at ${marker("open-after")} (x:7654326:8765437)(`,
      `    at ${marker("bare-closed")} x):7654327:8765438`,
    ].join("\n");
    const message = `${marker("message")} at ${marker("inline")}:11:22`;
    const { text, file } = await attachment([
      errorEvent({ source: "unhandledrejection", name: "Error", message, stack, filename: marker("filename"), lineno: -1, colno: 1.5 }),
      errorEvent({ stack: "", lineno: "12", colno: Number.NaN }),
    ]);

    expect(file.events.map(withoutTimes)).toEqual([
      { schemaVersion: 1, kind: "error", source: "unhandledrejection", message: MASKED, name: MASKED, stack: MASKED, filename: MASKED },
      { schemaVersion: 1, kind: "error", source: "error", message: MASKED, stack: MASKED },
    ]);
    expect(text).not.toMatch(/synthetic|x:|12a|1234567890|765432|876543/);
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
    expect(maskEvidenceEvent(errorEvent({ source: marker("source") }))).toBeNull();
    const throwing = new Proxy(errorEvent({}), {
      get: (target, key) => {
        if (key === "stack") throw new Error(marker("getter"));
        return Reflect.get(target, key) as unknown;
      },
    });
    expect(maskEvidenceEvent(throwing)).toBeNull();
    const breadcrumb = { schemaVersion: 1, kind: "breadcrumb", seq: 1, timestamp: ANCHOR, type: "custom", message: marker("breadcrumb") };
    expect(maskEvidenceEvent(breadcrumb as EvidenceEvent)).toBeNull();
    const network = { schemaVersion: 1, kind: "network", seq: 2, timestamp: ANCHOR, transport: "fetch", method: "GET", url: "/api", status: 500 };
    expect(maskEvidenceEvent(network as EvidenceEvent)).toBe(network);
  });
});

describe("scanStackLocations", () => {
  /** Characters read per character of input, at most: one forward pass, plus a bounded look back from each line end. */
  const LINEAR_BOUND = 4;
  const V8: StackShape = { style: "v8", header: "Error" };
  const AT_SIGN: StackShape = { style: "at-sign", header: "" };
  const malformed: Record<string, (size: number) => string> = {
    "one long frame-like line with no end": (size) => `    at ${"1:".repeat(size / 2)}`,
    "colons and digits after an @": (size) => `@${":1".repeat(size / 2)}`,
    "frames whose numbers are too long": (size) => `    at x (${"9".repeat(20)}:${"9".repeat(20)})\n`.repeat(size / 50),
    "unclosed and unopened parentheses": (size) => "    at x (y:1:2\n    at y:3:4)\n    at ((((:5:6))))\n".repeat(size / 50),
    "one line of nested parentheses": (size) => `    at ${"(".repeat(size / 2)}x:1:2${")".repeat(size / 2)}`,
    "one line of closing parentheses": (size) => `    at x (y${"):1:2".repeat(size / 5)}`,
    "at signs with whitespace beside them": (size) => "x @ y:1:2\n".repeat(size / 10),
    "lines of only digits and colons": (size) => "@1:2:3:4:5:6:7:8:9:0\n".repeat(size / 20),
    "blank lines": (size) => "\n".repeat(size),
    "indentation with no frame": (size) => " ".repeat(size),
    "short valid frames": (size) => "    at x:1:2\n@x:1:2\n".repeat(size / 20),
  };

  for (const [name, build] of Object.entries(malformed)) {
    // A V8 stack under its header, and one that is all header.
    const shapes: Record<string, (stack: string) => StackShape> = { v8: () => V8, "at-sign": () => AT_SIGN, "v8 header": (stack) => ({ style: "v8", header: stack }) };
    for (const [shapeName, shape] of Object.entries(shapes)) {
      it(`reads ${name} in linear work as it grows (${shapeName})`, () => {
        const steps = [1_000, 10_000, 100_000].map((size) => {
          const stack = `Error\n${build(size)}`;
          const result = scanStackLocations(stack, shape(stack), Infinity);
          expect(result.steps).toBeLessThanOrEqual(LINEAR_BOUND * (stack.length + 1));
          return result.steps / (stack.length + 1);
        });
        // The work per character stays the same as the input grows a hundredfold.
        expect(Math.max(...steps) / Math.min(...steps)).toBeLessThan(1.1);
      });
    }
  }

  it("reads only its own style's frames, after a V8 stack's header, and none when the stack does not start with it", () => {
    const stack = "Error: a@x:1:2\n    at b (x:3:4)\n@x:5:6\n    at x:7:8";
    expect(scanStackLocations(stack, { style: "v8", header: "Error: a@x:1:2" }).locations).toEqual([{ line: 3, column: 4 }, { line: 7, column: 8 }]);
    expect(scanStackLocations(stack, { style: "v8", header: "Error: a@x:1:2\n    at b (x:3:4)" }).locations).toEqual([{ line: 7, column: 8 }]);
    for (const header of ["Error: a", "Error", "", "Error: a@x:1:2\n    at", `${stack}\n`, "TypeError: a@x:1:2"]) {
      expect(scanStackLocations(stack, { style: "v8", header }).locations).toEqual([]);
    }
    expect(scanStackLocations(stack, AT_SIGN).locations).toEqual([{ line: 1, column: 2 }, { line: 5, column: 6 }]);
  });

  it("stops at the frame limit", () => {
    expect(scanStackLocations("@x:1:2\n".repeat(200), AT_SIGN).locations).toHaveLength(50);
    expect(scanStackLocations(`Error\n${"    at x:1:2\n".repeat(200)}`, V8).locations).toHaveLength(50);
  });
});
