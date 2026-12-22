import {
  announcementResponseSchema,
  feedbackListResponseSchema,
  parseMessage,
  type Announcement,
} from "@iterbar/core";
import { iterbarPaths } from "@iterbar/core/node";
import { lstat, readdir } from "node:fs/promises";
import { uptime } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../mcp/daemon-client.js";
import { waitForFeedback } from "../mcp/wait.js";
import { temporaryProject } from "../store/test-support/helpers.js";
import { suspendAwareElapsed, UpdateAnnouncement } from "./announcement.js";
import { startDaemon, type RunningDaemon } from "./daemon.js";
import { bearer, connectEvents, EventClient, json } from "./test-support/client.js";

const START = Date.parse("2026-11-03T10:00:00.000Z");

let root: string;
let cleanup: () => Promise<void>;
let clock: number;
const running: RunningDaemon[] = [];
const clients: EventClient[] = [];
const unexpected: unknown[] = [];

beforeEach(async () => {
  ({ root, cleanup } = await temporaryProject());
  clock = START;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.close();
  await Promise.all(running.splice(0).map((daemon) => daemon.close()));
  await cleanup();
  expect(unexpected.splice(0)).toEqual([]);
});

async function start(): Promise<RunningDaemon> {
  const daemon = await startDaemon({
    projectRoot: root,
    onError: (error) => unexpected.push(error),
    now: () => clock,
    elapsed: () => clock - START,
  });
  running.push(daemon);
  return daemon;
}

async function events(daemon: RunningDaemon): Promise<EventClient> {
  const result = await connectEvents(daemon.info);
  if (!result.accepted) throw new Error(`events refused: ${result.status} ${result.text}`);
  clients.push(result.client);
  return result.client;
}

function announce(daemon: RunningDaemon, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${daemon.url}/announcement`, {
    method: "POST",
    headers: { ...bearer(daemon.info.token), ...json },
    body: JSON.stringify({ schemaVersion: 2, ...body }),
  });
}

async function announced(response: Response): Promise<Announcement | null> {
  expect(response.status).toBe(200);
  return parseMessage(announcementResponseSchema, await response.json(), "announcement response").announcement;
}

async function current(daemon: RunningDaemon): Promise<Announcement | null> {
  return announced(await fetch(`${daemon.url}/announcement`, { headers: bearer(daemon.info.token) }));
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

/**
 * Every file and directory under `.iterbar/`, itself included, with the identity, size and change times a write moves.
 * Creating, renaming or removing an entry moves its directory's times, so a temporary file that is gone again shows too.
 */
async function storeState(): Promise<Record<string, string>> {
  const { directory } = iterbarPaths(root);
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  const paths = [directory, ...entries.map((entry) => join(entry.parentPath, entry.name))];
  const state: Record<string, string> = {};
  for (const path of paths) {
    const { ino, size, mtimeNs, ctimeNs } = await lstat(path, { bigint: true });
    state[relative(directory, path)] = [ino, size, mtimeNs, ctimeNs].join(":");
  }
  return state;
}

describe("update announcements", () => {
  it("announces, serves the current one to a client that asks later, and publishes update.announced", async () => {
    const daemon = await start();
    const client = await events(daemon);
    expect(await current(daemon)).toBeNull();

    const made = await announced(await announce(daemon, { note: "Switching branches <b>now</b>", etaSeconds: 45 }));
    expect(made).toEqual({
      note: "Switching branches <b>now</b>",
      etaSeconds: 45,
      announcedAt: "2026-11-03T10:00:00.000Z",
      expiresAt: "2026-11-03T10:01:15.000Z",
    });
    expect(await client.next()).toEqual({ schemaVersion: 2, type: "update.announced", announcement: made });
    // A bar that connects now reads it.
    expect(await current(daemon)).toEqual(made);
  });

  it("expires etaSeconds plus 30 seconds after it was made, or 60 seconds without etaSeconds", async () => {
    const daemon = await start();
    const withEta = await announced(await announce(daemon, { note: "Rebuilding", etaSeconds: 10 }));
    expect(withEta?.expiresAt).toBe("2026-11-03T10:00:40.000Z");
    clock = START + 39_999;
    expect(await current(daemon)).toEqual(withEta);
    clock = START + 40_000;
    expect(await current(daemon)).toBeNull();

    clock = START + 100_000;
    const withoutEta = await announced(await announce(daemon, { note: "Rebuilding" }));
    expect(withoutEta).toEqual({ note: "Rebuilding", announcedAt: "2026-11-03T10:01:40.000Z", expiresAt: "2026-11-03T10:02:40.000Z" });
    clock = START + 159_999;
    expect(await current(daemon)).toEqual(withoutEta);
    clock = START + 160_000;
    expect(await current(daemon)).toBeNull();
  });

  it("clears on a clear request and publishes the change once", async () => {
    const daemon = await start();
    const client = await events(daemon);
    await announce(daemon, { note: "Switching branches", etaSeconds: 60 });
    await client.next();

    expect(await announced(await announce(daemon, { clear: true }))).toBeNull();
    expect(await client.next()).toEqual({ schemaVersion: 2, type: "update.announced", announcement: null });
    expect(await current(daemon)).toBeNull();
    // Clearing again changes nothing, so nothing is published.
    expect(await announced(await announce(daemon, { clear: true }))).toBeNull();
    await expect(client.next(300)).rejects.toThrow("No daemon event arrived");
  });

  it("replaces the current announcement with a new one", async () => {
    const daemon = await start();
    const client = await events(daemon);
    await announce(daemon, { note: "Switching branches", etaSeconds: 60 });
    await client.next();
    clock = START + 5_000;
    const second = await announced(await announce(daemon, { note: "Running migrations", etaSeconds: 120 }));
    expect(second).toEqual({
      note: "Running migrations", etaSeconds: 120, announcedAt: "2026-11-03T10:00:05.000Z", expiresAt: "2026-11-03T10:02:35.000Z",
    });
    expect(await client.next()).toEqual({ schemaVersion: 2, type: "update.announced", announcement: second });
    expect(await current(daemon)).toEqual(second);
    // The first one's expiry no longer applies.
    clock = START + 95_000;
    expect(await current(daemon)).toEqual(second);
  });

  it.each([
    ["a note over 200 characters", { note: "n".repeat(201), etaSeconds: 30 }],
    ["an etaSeconds of 0", { note: "Rebuilding", etaSeconds: 0 }],
    ["an etaSeconds of 601", { note: "Rebuilding", etaSeconds: 601 }],
    ["no note", { etaSeconds: 30 }],
    ["a clear with a note", { clear: true, note: "Rebuilding" }],
  ])("refuses %s with invalid_request and keeps the current one", async (_, body) => {
    const daemon = await start();
    const kept = await announced(await announce(daemon, { note: "Switching branches", etaSeconds: 60 }));
    const response = await announce(daemon, body);
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_request");
    expect(await current(daemon)).toEqual(kept);
  });

  it("requires the token", async () => {
    const daemon = await start();
    const response = await fetch(`${daemon.url}/announcement`, { method: "POST", headers: json, body: JSON.stringify({ schemaVersion: 2, note: "x" }) });
    expect(response.status).toBe(401);
    expect(await current(daemon)).toBeNull();
  });

  it("creates no feedback item, writes nothing to .iterbar/ and does not end or wake wait_for_feedback", async () => {
    const daemon = await start();
    // The MCP server's own client of this daemon, with its listings counted and the wait's own stream observed.
    const client = new DaemonClient({ projectRoot: root });
    const listFeedback = client.listFeedback.bind(client);
    let listings = 0;
    let subscribed = false;
    let relisting = false;
    let relistDone!: () => void;
    const relisted = new Promise<void>((resolve) => (relistDone = resolve));
    vi.spyOn(client, "listFeedback").mockImplementation((query, signal) => {
      listings += 1;
      const listing = listFeedback(query, signal);
      if (subscribed && !relisting) {
        relisting = true;
        listing.then(relistDone, relistDone);
      }
      return listing;
    });
    const openEvents = client.openEvents.bind(client);
    let stream!: (events: EventClient) => void;
    const streamOpen = new Promise<EventClient>((resolve) => (stream = resolve));
    vi.spyOn(client, "openEvents").mockImplementation(async (signal) => {
      const socket = await openEvents(signal);
      subscribed = true;
      stream(new EventClient(socket));
      return socket;
    });

    const timeoutMs = 3_000;
    const started = Date.now();
    const deadline = started + timeoutMs;
    let settled = false;
    const waiting = waitForFeedback(client, { timeoutMs, signal: new AbortController().signal }).finally(() => (settled = true));
    const received = await streamOpen;
    // The wait lists once more right after it subscribes; let that listing complete before counting.
    await relisted;
    const listedBefore = listings;
    expect(settled).toBe(false);
    // Let file times move on from the daemon's own start-up writes, so any later write changes them.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const before = await storeState();
    expect(Object.keys(before)).toEqual(expect.arrayContaining(["", "daemon.json", "store.lock"]));
    const made = await announced(await announce(daemon, { note: "Switching branches", etaSeconds: 30 }));
    expect(await storeState()).toEqual(before);
    await announced(await announce(daemon, { clear: true }));
    expect(await storeState()).toEqual(before);

    // Both events reach the wait's own stream while it is still waiting, before its deadline.
    expect(await received.next(deadline - Date.now())).toEqual({ schemaVersion: 2, type: "update.announced", announcement: made });
    expect(await received.next(deadline - Date.now())).toEqual({ schemaVersion: 2, type: "update.announced", announcement: null });
    expect(settled).toBe(false);
    // Give a wake-up the time to list again, then check that none did.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(listings).toBe(listedBefore);
    expect(settled).toBe(false);

    const result = await waiting;
    expect(result.outcome).toBe("timeout");
    expect(result.items).toEqual([]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(timeoutMs - 100);
    expect(listings).toBe(listedBefore);

    const list = await fetch(`${daemon.url}/feedback`, { headers: bearer(daemon.info.token) });
    expect(parseMessage(feedbackListResponseSchema, await list.json(), "feedback list").items).toEqual([]);
    expect(await storeState()).toEqual(before);
  });
});

describe("UpdateAnnouncement expiry", () => {
  /** A clock and a schedule the test advances by hand. */
  function manual() {
    let now = START;
    const pending: { at: number; run: () => void; cancelled: boolean }[] = [];
    return {
      now: () => now,
      schedule: (ms: number, run: () => void) => {
        const entry = { at: now + ms, run, cancelled: false };
        pending.push(entry);
        return () => (entry.cancelled = true);
      },
      advance(ms: number) {
        now += ms;
        for (const entry of pending.splice(0)) {
          if (entry.cancelled) continue;
          if (entry.at <= now) entry.run();
          else pending.push(entry);
        }
      },
      get scheduled() {
        return pending.filter((entry) => !entry.cancelled).length;
      },
    };
  }

  it("publishes null when the announcement expires on its own", () => {
    const time = manual();
    const changes: (Announcement | null)[] = [];
    const board = new UpdateAnnouncement({ now: time.now, elapsed: time.now, schedule: time.schedule, onChange: (change) => changes.push(change) });
    const made = board.announce("Rebuilding", 5);
    time.advance(34_999);
    expect(changes).toEqual([made]);
    time.advance(1);
    expect(changes).toEqual([made, null]);
    expect(board.current()).toBeNull();
  });

  it("expires on elapsed time, so a wall-clock step neither ends nor extends it", () => {
    const time = manual();
    let wall = START;
    const changes: (Announcement | null)[] = [];
    const board = new UpdateAnnouncement({ now: () => wall, elapsed: time.now, schedule: time.schedule, onChange: (change) => changes.push(change) });
    const made = board.announce("Rebuilding", 10);
    expect(made.expiresAt).toBe("2026-11-03T10:00:40.000Z");
    // The wall clock jumps an hour ahead, past expiresAt, while only a second has elapsed.
    wall = START + 3_600_000;
    time.advance(1_000);
    expect(board.current()).toEqual(made);
    expect(changes).toEqual([made]);
    // Stepping it back does not extend it either.
    wall = START - 3_600_000;
    time.advance(38_999);
    expect(board.current()).toEqual(made);
    time.advance(1);
    expect(changes).toEqual([made, null]);
    expect(board.current()).toBeNull();
  });

  it("counts time spent suspended, on the next read and within a second of resuming", () => {
    const time = manual();
    let elapsed = 0;
    const changes: (Announcement | null)[] = [];
    const board = new UpdateAnnouncement({ now: time.now, elapsed: () => elapsed, schedule: time.schedule, onChange: (change) => changes.push(change) });
    // Suspended for an hour: the deadline clock moves on while no timer does.
    const first = board.announce("Rebuilding", 600);
    elapsed += 3_600_000;
    expect(changes).toEqual([first]);
    time.advance(1_000);
    expect(changes).toEqual([first, null]);
    const second = board.announce("Migrating", 600);
    elapsed += 3_600_000;
    expect(board.current()).toBeNull();
    expect(changes).toEqual([first, null, second, null]);
    expect(time.scheduled).toBe(0);
  });

  it("reads the system uptime on Linux, where performance.now stops during suspend", () => {
    const before = uptime() * 1000;
    const linux = suspendAwareElapsed("linux");
    expect(linux).toBeGreaterThanOrEqual(before);
    expect(linux).toBeLessThanOrEqual(uptime() * 1000);
    const started = performance.now();
    const other = suspendAwareElapsed("darwin");
    expect(other).toBeGreaterThanOrEqual(started);
    expect(other).toBeLessThanOrEqual(performance.now());
  });

  it("drops a replaced announcement's expiry, and every pending expiry on close", () => {
    const time = manual();
    const changes: (Announcement | null)[] = [];
    const board = new UpdateAnnouncement({ now: time.now, elapsed: time.now, schedule: time.schedule, onChange: (change) => changes.push(change) });
    board.announce("First", 1);
    const second = board.announce("Second", 600);
    expect(time.scheduled).toBe(1);
    time.advance(31_000);
    expect(changes.at(-1)).toEqual(second);

    board.close();
    expect(time.scheduled).toBe(0);
  });

  it("reschedules for the remaining elapsed duration when the timer fires early", () => {
    const time = manual();
    let elapsed = 0;
    const changes: (Announcement | null)[] = [];
    const board = new UpdateAnnouncement({ now: time.now, elapsed: () => elapsed, schedule: time.schedule, onChange: (change) => changes.push(change) });
    const made = board.announce("Rebuilding", 5);
    // The timer fires after 35 s of its own clock, while only 20 s have elapsed on the deadline clock.
    elapsed = 20_000;
    time.advance(35_000);
    expect(changes).toEqual([made]);
    expect(board.current()).toEqual(made);
    expect(time.scheduled).toBe(1);
    // Still active until the rescheduled remaining 15 s elapse.
    elapsed = 34_999;
    time.advance(14_999);
    expect(changes).toEqual([made]);
    expect(board.current()).toEqual(made);
    elapsed = 35_000;
    time.advance(1);
    expect(changes).toEqual([made, null]);
    expect(board.current()).toBeNull();
    expect(time.scheduled).toBe(0);
    // Closing cancels a rescheduled expiry too.
    const second = board.announce("Migrating", 5);
    elapsed = 50_000;
    time.advance(35_000);
    expect(time.scheduled).toBe(1);
    board.close();
    expect(time.scheduled).toBe(0);
    elapsed = 70_000;
    time.advance(20_000);
    expect(changes).toEqual([made, null, second]);
  });
});
