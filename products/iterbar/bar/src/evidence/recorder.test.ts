import { EVIDENCE_WINDOW_AFTER_MS, EVIDENCE_WINDOW_BEFORE_MS, evidenceWindowSchema } from "@iterbar/core";
import {
  ConsoleCollector, NetworkCollector, validateEvidenceEvent, type CollectWindow, type EvidenceEvent, type NetworkEvidenceEvent,
} from "catchfn";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MASKED } from "./mask.js";
import { encodeEvidence, EvidenceRecorder, type EvidenceFile, type EvidenceSource } from "./recorder.js";

/** A collector holding fixed events, which counts its starts and stops and filters like catchfn's (inclusive bounds). */
function fixedSource(events: EvidenceEvent[]): EvidenceSource & { starts: number; stops: number } {
  return {
    starts: 0,
    stops: 0,
    start() {
      this.starts += 1;
    },
    stop() {
      this.stops += 1;
    },
    collect({ since = -Infinity, until = Infinity }: CollectWindow) {
      return events.filter((event) => event.timestamp >= since && event.timestamp <= until);
    },
  };
}

let seq = 0;
const networkEvent = (timestamp: number, url: string): NetworkEvidenceEvent =>
  ({ schemaVersion: 1, kind: "network", seq: seq++, timestamp, transport: "fetch", method: "GET", url, status: 500 });
const socketEvent = (timestamp: number, url: string): EvidenceEvent =>
  ({ schemaVersion: 1, kind: "websocket", seq: seq++, timestamp, type: "open", url });
const errorEvent = (timestamp: number, message: string): EvidenceEvent =>
  ({
    schemaVersion: 1, kind: "error", seq: seq++, timestamp, source: "error", name: "Error", message: `Uncaught Error: ${message}`,
    stack: `Error: ${message}\n    at http://localhost:5173/src/app.ts:3:7`,
  });
/** A made-up credential, built at runtime so no committed literal looks like one. */
const fakeToken = ["test", "token", "value"].join("-");

const ANCHOR = Date.parse("2026-11-28T10:00:00.000Z");

async function readFile(blob: Blob): Promise<EvidenceFile> {
  return JSON.parse(await blob.text()) as EvidenceFile;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("EvidenceRecorder.snapshot", () => {
  it("attaches the events from 30 s before the anchor to 5 s after it, and nothing outside", async () => {
    const inside = [
      networkEvent(ANCHOR - EVIDENCE_WINDOW_BEFORE_MS, "http://localhost:5173/api/first"),
      networkEvent(ANCHOR - 1000, "http://localhost:5173/api/fail"),
      socketEvent(ANCHOR + EVIDENCE_WINDOW_AFTER_MS, "ws://localhost:5173/last"),
    ];
    const outside = [
      networkEvent(ANCHOR - EVIDENCE_WINDOW_BEFORE_MS - 1, "http://localhost:5173/api/too-early"),
      socketEvent(ANCHOR + EVIDENCE_WINDOW_AFTER_MS + 1, "ws://localhost:5173/too-late"),
    ];
    const recorder = new EvidenceRecorder({ sources: () => [fixedSource([...outside, ...inside])] });
    recorder.acquire();

    const snapshot = recorder.snapshot(ANCHOR);
    const file = await readFile(snapshot.file);

    expect(file.events).toEqual(inside);
    expect(file.window).toEqual({ start: ANCHOR - 30_000, end: ANCHOR + 5000 });
    expect(file.omittedEvents).toBe(0);
    expect(snapshot.window).toEqual({ start: "2026-11-28T09:59:30.000Z", end: "2026-11-28T10:00:05.000Z", eventCount: 3 });
    expect(evidenceWindowSchema.safeParse(snapshot.window).success).toBe(true);
    expect(snapshot.file.type).toBe("application/json");
    for (const event of file.events) expect(validateEvidenceEvent(event)).toEqual([]);
  });

  it("orders events of every collector by time, then by capture order", async () => {
    const late = networkEvent(ANCHOR, "http://localhost:5173/late");
    const early = networkEvent(ANCHOR - 10, "http://localhost:5173/a");
    const tieFirst = networkEvent(ANCHOR - 5, "http://localhost:5173/tie-first");
    const tieSecond = socketEvent(ANCHOR - 5, "ws://localhost:5173/socket");
    const recorder = new EvidenceRecorder({ sources: () => [fixedSource([late, tieFirst]), fixedSource([tieSecond, early])] });
    recorder.acquire();

    expect((await readFile(recorder.snapshot(ANCHOR).file)).events).toEqual([early, tieFirst, tieSecond, late]);
  });

  it("leaves out the bar's traffic to its daemon and the dev server's Iterbar endpoints, and keeps the page's", async () => {
    vi.stubGlobal("location", { href: "http://localhost:5173/app/page" });
    const page = [
      networkEvent(ANCHOR, "/api/items"),
      networkEvent(ANCHOR, "http://127.0.0.1:9999/feedback"),
      socketEvent(ANCHOR, "ws://localhost:5173/"),
      networkEvent(ANCHOR, "[UNREAD_URL]"),
      // Another origin's path that happens to contain the segment is the page's own request.
      networkEvent(ANCHOR, "https://api.example.com/__iterbar/config"),
    ];
    const own = [
      networkEvent(ANCHOR, "http://127.0.0.1:4555/feedback"),
      socketEvent(ANCHOR, "ws://127.0.0.1:4555/events"),
      networkEvent(ANCHOR, "/app/__iterbar/config"),
      networkEvent(ANCHOR, "http://localhost:5173/__iterbar/updates"),
    ];
    const recorder = new EvidenceRecorder({ sources: () => [fixedSource([...page, ...own])] });
    recorder.acquire();
    recorder.ignoreDaemon("http://127.0.0.1:4555");

    expect((await readFile(recorder.snapshot(ANCHOR).file)).events).toEqual(page);
  });

  it("attaches and counts console and error events masked, and the network events as recorded", async () => {
    // As catchfn records a console call: its level and argument count, never an argument.
    const logged: EvidenceEvent = {
      schemaVersion: 2, kind: "console", seq: seq++, timestamp: ANCHOR, level: "error", argumentCount: 3, source: "console",
    };
    // An older console event, with its arguments, is not what catchfn records now: it is left out.
    const legacy = {
      schemaVersion: 1, kind: "console", seq: seq++, timestamp: ANCHOR, level: "log", args: ["signed in", `Bearer ${fakeToken}`],
    } as EvidenceEvent;
    const thrown = errorEvent(ANCHOR, `request failed for ${fakeToken}`);
    const failed = networkEvent(ANCHOR, "http://localhost:5173/api/fail");
    const breadcrumb = { schemaVersion: 1, kind: "breadcrumb", seq: seq++, timestamp: ANCHOR, type: "custom", message: fakeToken } as EvidenceEvent;
    const recorder = new EvidenceRecorder({ sources: () => [fixedSource([logged, legacy, thrown, failed, breadcrumb])], now: () => ANCHOR });
    recorder.acquire();

    const snapshot = recorder.snapshot(ANCHOR);
    const text = await snapshot.file.text();
    expect(text).not.toContain(fakeToken);
    expect(text).not.toContain("signed in");
    expect(text).not.toContain("app.ts");
    expect((JSON.parse(text) as EvidenceFile).events).toEqual([
      { schemaVersion: 1, kind: "console", seq: logged.seq, timestamp: ANCHOR, level: "error", args: [MASKED, MASKED, MASKED] },
      { schemaVersion: 1, kind: "error", seq: thrown.seq, timestamp: ANCHOR, source: "error", message: MASKED, name: MASKED, stack: MASKED },
      failed,
    ]);
    expect(snapshot.window.eventCount).toBe(3);
    expect(recorder.recentCount()).toBe(3);
    // The view, the composer's count and the attachment all read the masked events.
    expect(recorder.events(ANCHOR, ANCHOR).map((event) => event.kind)).toEqual(["console", "error", "network"]);
  });

  it("is an empty attachment, not none, when the window holds no events", async () => {
    const recorder = new EvidenceRecorder({ sources: () => [fixedSource([])] });
    recorder.acquire();
    const snapshot = recorder.snapshot(ANCHOR);
    expect(snapshot.window.eventCount).toBe(0);
    expect((await readFile(snapshot.file)).events).toEqual([]);
  });
});

describe("pageEvidence", () => {
  it("records the page's console, network and WebSocket traffic from the moment a bar acquires it, the console masked", async () => {
    vi.resetModules();
    // Silenced before the console collector wraps it, so the call below prints nothing.
    const silent = vi.spyOn(console, "error").mockImplementation(() => {});
    const { error } = console;
    const { fetch, WebSocket } = globalThis;
    const { pageEvidence } = await import("./recorder.js");
    let release = (): void => {};
    try {
      release = pageEvidence().acquire();
      expect(globalThis.fetch).not.toBe(fetch);
      expect(globalThis.WebSocket).not.toBe(WebSocket);
      expect(console.error).not.toBe(error);
      const at = Date.now();
      console.error(`Bearer ${fakeToken}`, { authorization: fakeToken });
      await globalThis.fetch("data:text/plain,ok");
      const events = pageEvidence().events(at, Date.now());
      expect(events.map((event) => event.kind)).toEqual(["console", "network"]);
      expect(events[0]).toMatchObject({ kind: "console", level: "error", args: [MASKED, MASKED] });
      expect(await pageEvidence().snapshot(at).file.text()).not.toContain(fakeToken);
      release();
      // The last release puts back what the page had.
      expect(globalThis.fetch).toBe(fetch);
      expect(console.error).toBe(error);
    } finally {
      release();
      silent.mockRestore();
    }
  });
});

describe("encodeEvidence", () => {
  it("drops the oldest events to stay within the size limit, and says how many", () => {
    const events = Array.from({ length: 20 }, (_, index) => networkEvent(ANCHOR + index, `http://localhost:5173/${"x".repeat(100)}`));
    const window = { start: ANCHOR - 30_000, end: ANCHOR + 5000 };
    const whole = encodeEvidence(events, window, Infinity).text.length;
    const limit = Math.floor(whole / 2);

    const { text, eventCount } = encodeEvidence(events, window, limit);
    const file = JSON.parse(text) as EvidenceFile;

    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(limit);
    expect(eventCount).toBeGreaterThan(0);
    expect(eventCount).toBeLessThan(20);
    expect(file.events).toEqual(events.slice(20 - eventCount));
    expect(file.omittedEvents).toBe(20 - eventCount);
  });
});

describe("EvidenceRecorder.acquire", () => {
  it("starts the collectors for the first user and stops them after the last release, once per release", () => {
    const source = fixedSource([]);
    const recorder = new EvidenceRecorder({ sources: () => [source] });
    const releaseA = recorder.acquire();
    const releaseB = recorder.acquire();
    expect(source.starts).toBe(1);
    releaseA();
    releaseA();
    expect(recorder.running).toBe(true);
    expect(source.stops).toBe(0);
    releaseB();
    expect(recorder.running).toBe(false);
    expect(source.stops).toBe(1);
    recorder.acquire();
    expect(source.starts).toBe(2);
  });

  it("keeps the other collectors when one fails to start or collect", async () => {
    const broken: EvidenceSource = {
      start: () => { throw new Error("cannot patch"); },
      stop: () => {},
      collect: () => { throw new Error("cannot read"); },
    };
    const event = networkEvent(ANCHOR, "http://localhost:5173/kept");
    const recorder = new EvidenceRecorder({ sources: () => [broken, fixedSource([event])] });
    recorder.acquire();
    expect((await readFile(recorder.snapshot(ANCHOR).file)).events).toEqual([event]);
  });

  it("puts back what catchfn's console collector replaced before it failed part-way, and the other collectors run", () => {
    const info = Object.getOwnPropertyDescriptor(console, "info")!;
    const { log, error } = console;
    const { fetch } = globalThis;
    // console.log is replaced before console.info, which cannot be.
    Object.defineProperty(console, "info", { ...info, writable: false });
    try {
      const recorder = new EvidenceRecorder({ sources: () => [new ConsoleCollector(10), new NetworkCollector(10)] });
      const release = recorder.acquire();
      expect(console.log).toBe(log);
      expect(console.error).toBe(error);
      expect(globalThis.fetch).not.toBe(fetch);
      release();
      expect(console.log).toBe(log);
      expect(globalThis.fetch).toBe(fetch);
      // Starting again fails the same way and leaves nothing behind either.
      recorder.acquire()();
      expect(console.log).toBe(log);
      expect(globalThis.fetch).toBe(fetch);
    } finally {
      Object.defineProperty(console, "info", info);
    }
  });

  it("puts back on the last release what could not be put back when a collector failed, unless the page replaced it", () => {
    const warn = Object.getOwnPropertyDescriptor(console, "warn")!;
    const debug = Object.getOwnPropertyDescriptor(console, "debug")!;
    const left = () => {};
    // Replaces two methods and locks them, then fails.
    const locking: EvidenceSource = {
      start: () => {
        for (const key of ["warn", "debug"] as const) Object.defineProperty(console, key, { ...warn, value: left, writable: false });
        throw new Error("cannot patch");
      },
      stop: () => {},
      collect: () => [],
    };
    const pageOwn = () => {};
    try {
      const recorder = new EvidenceRecorder({ sources: () => [locking] });
      const release = recorder.acquire();
      expect(console.warn).toBe(left);
      Object.defineProperty(console, "warn", { ...warn, value: left, writable: true });
      Object.defineProperty(console, "debug", { ...debug, value: pageOwn, writable: true });
      release();
      expect(console.warn).toBe(warn.value);
      expect(console.debug).toBe(pageOwn);
    } finally {
      Object.defineProperty(console, "warn", warn);
      Object.defineProperty(console, "debug", debug);
    }
  });

  it("never throws when a page global cannot be read: the collectors that can start record, and nothing stays patched", async () => {
    const { log } = console;
    const { fetch } = globalThis;
    // A locked-down page whose XMLHttpRequest throws when read: catchfn's network collector fails after replacing fetch.
    Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, get: () => { throw new Error("locked"); } });
    try {
      const recorded = new ConsoleCollector(10);
      const recorder = new EvidenceRecorder({ sources: () => [recorded, new NetworkCollector(10)] });
      let release: () => void = () => {};
      expect(() => { release = recorder.acquire(); }).not.toThrow();
      expect(globalThis.fetch).toBe(fetch);
      const at = Date.now();
      console.log("recorded on a locked-down page");
      expect(recorded.collect({ since: at - 1000, until: at + 1000 })).toHaveLength(1);
      // Evidence only masked.
      expect(recorder.events(at - 1000, at + 1000)).toEqual([expect.objectContaining({ kind: "console", level: "log", args: [MASKED] })]);
      expect(() => release()).not.toThrow();
      expect(console.log).toBe(log);
    } finally {
      Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    }
  });

  it("puts back what the collectors replaced when the page locked some of it after they started, and records again after", () => {
    const info = Object.getOwnPropertyDescriptor(console, "info")!;
    const fetchSlot = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
    const { log, error } = console;
    // A minimal XMLHttpRequest, so the network collector replaces its open and send after fetch.
    class FakeRequest {
      open(): void {}
      send(): void {}
    }
    const { open, send } = FakeRequest.prototype;
    Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, writable: true, value: FakeRequest });
    const lock = (writable: boolean) => {
      Object.defineProperty(console, "info", { ...info, value: console.info, writable });
      Object.defineProperty(globalThis, "fetch", { ...fetchSlot, value: globalThis.fetch, writable });
    };
    try {
      let latest = new ConsoleCollector(10);
      const recorder = new EvidenceRecorder({ sources: () => [latest = new ConsoleCollector(10), new NetworkCollector(10)] });
      const release = recorder.acquire();
      expect(console.log).not.toBe(log);
      expect(FakeRequest.prototype.open).not.toBe(open);
      // The page makes console.info and fetch read-only while they hold the collectors' functions: their own stop
      // throws part-way, before it gets to console.warn or XMLHttpRequest.
      lock(false);
      expect(() => release()).not.toThrow();
      expect(console.log).toBe(log);
      expect(console.error).toBe(error);
      expect(FakeRequest.prototype.open).toBe(open);
      expect(FakeRequest.prototype.send).toBe(send);
      expect(console.info).not.toBe(info.value);
      // Unlocked again, a new use records (catchfn's stopped collector would not), and its release puts back the rest.
      lock(true);
      const releaseAgain = recorder.acquire();
      const at = Date.now();
      console.log("recorded after the restart");
      expect(latest.collect({ since: at - 1000, until: at + 1000 })).toHaveLength(1);
      releaseAgain();
      expect(console.log).toBe(log);
      expect(console.info).toBe(info.value);
      expect(globalThis.fetch).toBe(fetchSlot.value);
      expect(FakeRequest.prototype.open).toBe(open);
    } finally {
      Object.defineProperty(console, "info", info);
      Object.defineProperty(globalThis, "fetch", fetchSlot);
      Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    }
  });
});
