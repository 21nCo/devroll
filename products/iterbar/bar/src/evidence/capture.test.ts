import type { CollectWindow, EvidenceEvent } from "catchfn";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvidenceCapture } from "./capture.js";
import { EvidenceRecorder, type EvidenceFile } from "./recorder.js";

const START = Date.parse("2026-11-28T10:00:00.000Z");

/** A recorder over a list the test appends to, as a running collector would. */
function recorderWith(events: EvidenceEvent[]): EvidenceRecorder {
  const recorder = new EvidenceRecorder({
    sources: () => [{
      start: () => {},
      stop: () => {},
      collect: ({ since = -Infinity, until = Infinity }: CollectWindow) =>
        events.filter((event) => event.timestamp >= since && event.timestamp <= until),
    }],
  });
  recorder.acquire();
  return recorder;
}

let seq = 0;
/** A failed request whose path reads `text`, so a test can tell the events apart. */
const log = (text: string): EvidenceEvent =>
  ({ schemaVersion: 1, kind: "network", seq: seq++, timestamp: Date.now(), transport: "fetch", method: "GET", url: `/${text}`, status: 500 });

async function texts(capture: EvidenceCapture): Promise<string[] | null> {
  await capture.ready();
  const snapshot = capture.snapshot;
  if (!snapshot) return null;
  const file = JSON.parse(await snapshot.file.text()) as EvidenceFile;
  return file.events.map((event) => (event.kind === "network" ? event.url.slice(1) : event.kind));
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("EvidenceCapture", () => {
  it("is ready 5 s after the comment is sent, with what happened until then and nothing later", async () => {
    const events: EvidenceEvent[] = [];
    const recorder = recorderWith(events);
    vi.setSystemTime(START - 31_000);
    events.push(log("before the window"));
    vi.setSystemTime(START - 10_000);
    events.push(log("before the comment"));
    vi.setSystemTime(START);
    const settled = vi.fn();
    const capture = new EvidenceCapture(recorder, { signal: new AbortController().signal, onSettle: settled });

    vi.advanceTimersByTime(2000);
    events.push(log("after the comment"));
    expect(capture.state).toBe("collecting");
    expect(capture.eventCount).toBe(2);
    vi.advanceTimersByTime(2999);
    expect(capture.state).toBe("collecting");
    vi.advanceTimersByTime(1);
    expect(capture.state).toBe("ready");
    expect(settled).toHaveBeenCalledTimes(1);
    events.push(log("after the window"));

    expect(await texts(capture)).toEqual(["before the comment", "after the comment"]);
    expect(capture.eventCount).toBe(2);
  });

  it("waits for the window's end by the clock when a timer fires early", async () => {
    const recorder = recorderWith([]);
    let now = START;
    const capture = new EvidenceCapture(recorder, { signal: new AbortController().signal, now: () => now });
    now = START + 4000;
    vi.advanceTimersByTime(5000);
    expect(capture.state).toBe("collecting");
    now = START + 5000;
    vi.advanceTimersByTime(1000);
    expect(capture.state).toBe("ready");
    await capture.ready();
    expect(capture.snapshot?.window.end).toBe("2026-11-28T10:00:05.000Z");
  });

  it("gives no evidence once removed, before or after it is ready", async () => {
    const recorder = recorderWith([log("an error")]);
    const early = new EvidenceCapture(recorder, { signal: new AbortController().signal });
    early.remove();
    expect(early.state).toBe("removed");
    await early.ready();
    expect(early.snapshot).toBeNull();

    const late = new EvidenceCapture(recorder, { signal: new AbortController().signal });
    vi.advanceTimersByTime(5000);
    expect(late.state).toBe("ready");
    await late.ready();
    expect(late.snapshot?.window.eventCount).toBe(1);
    late.remove();
    expect(late.state).toBe("removed");
    expect(late.eventCount).toBe(0);
    await late.ready();
    expect(late.snapshot).toBeNull();
  });

  it("stops when the comment is withdrawn, and settles at once for one already withdrawn", async () => {
    const recorder = recorderWith([]);
    const withdraw = new AbortController();
    const capture = new EvidenceCapture(recorder, { signal: withdraw.signal });
    withdraw.abort();
    expect(capture.state).toBe("removed");
    await capture.ready();
    expect(capture.snapshot).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    const withdrawn = new EvidenceCapture(recorder, { signal: withdraw.signal });
    expect(withdrawn.state).toBe("removed");
    await withdrawn.ready();
    expect(withdrawn.snapshot).toBeNull();
  });
});
