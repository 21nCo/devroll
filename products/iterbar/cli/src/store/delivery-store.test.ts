import * as fs from "node:fs/promises";
import { readdir, readFile, writeFile } from "node:fs/promises";
import {
  acknowledgeResponseSchema,
  daemonPath,
  feedbackDelivery,
  feedbackEventKey,
  feedbackListResponseSchema,
  feedbackSchema,
  markDeliveredResponseSchema,
  MAX_DELIVERY_EVENTS,
  parseMessage,
  parseMessageJson,
  pendingEventKeys,
  replyEventKey,
  SCHEMA_VERSION,
  type EventRef,
  type Feedback,
} from "@iterbar/core";
import { feedbackRecordPath } from "@iterbar/core/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startDaemon, type RunningDaemon } from "../daemon/daemon.js";
import { acceptedEvents } from "../daemon/test-support/announcement.js";
import { bearer, json, multipart, send, type EventClient } from "../daemon/test-support/client.js";
import { formatId } from "./ids.js";
import { openFeedbackStore, type FeedbackStore, type OpenFeedbackStoreOptions } from "./store.js";
import { chooseVariantDraft, commentDraft, temporaryProject } from "./test-support/helpers.js";

const disk = vi.hoisted(() => ({ failFlushOf: null as RegExp | null, failRenameTo: null as string | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    open: (async (path: string, flags?: string | number, mode?: number) => {
      if (disk.failFlushOf !== null && flags === "r" && disk.failFlushOf.test(String(path))) {
        disk.failFlushOf = null;
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      return actual.open(path, flags, mode);
    }) as typeof actual.open,
    rename: (async (from: string, to: string) => {
      if (disk.failRenameTo !== null && disk.failRenameTo === to) {
        disk.failRenameTo = null;
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      return actual.rename(from, to);
    }) as typeof actual.rename,
  };
});

const START = Date.parse("2026-11-05T10:00:00.000Z");
const plainDraft = { ...commentDraft, evidenceWindow: null };
const userAuthor = { kind: "user", name: null } as const;
const agentAuthor = { kind: "agent", name: "agent-a" } as const;

let root: string;
let cleanup: () => Promise<void>;
let clockMs: number;
const stores: FeedbackStore[] = [];
const daemons: RunningDaemon[] = [];
const eventClients: EventClient[] = [];
const unexpected: unknown[] = [];

beforeEach(async () => {
  ({ root, cleanup } = await temporaryProject());
  clockMs = START;
});

afterEach(async () => {
  disk.failFlushOf = null;
  disk.failRenameTo = null;
  for (const client of eventClients.splice(0)) client.close();
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await cleanup();
  expect(unexpected.splice(0)).toEqual([]);
});

function setClock(iso: string): void {
  clockMs = Date.parse(iso);
}

async function openStore(options?: OpenFeedbackStoreOptions): Promise<FeedbackStore> {
  const store = await openFeedbackStore(root, { now: () => clockMs, ...options });
  stores.push(store);
  return store;
}

async function reopenStore(store: FeedbackStore, options?: OpenFeedbackStoreOptions): Promise<FeedbackStore> {
  await store.close();
  return openStore(options);
}

async function startTestDaemon(): Promise<RunningDaemon> {
  const daemon = await startDaemon({
    projectRoot: root,
    now: () => clockMs,
    onError: (error) => unexpected.push(error),
  });
  daemons.push(daemon);
  return daemon;
}

async function openEvents(daemon: RunningDaemon): Promise<EventClient> {
  const client = await acceptedEvents(daemon);
  eventClients.push(client);
  return client;
}

async function createOverHttp(daemon: RunningDaemon, draft = plainDraft): Promise<Feedback> {
  const form = await multipart({ feedback: draft });
  const response = await send(daemon.info, {
    method: "POST",
    path: daemonPath("createFeedback"),
    headers: { ...bearer(daemon.info.token), ...form.headers },
    body: form.body,
  });
  expect(response.status).toBe(201);
  return parseMessageJson(feedbackSchema, response.text, "created feedback");
}

function postDelivery(daemon: RunningDaemon, endpoint: "markDelivered" | "acknowledge", body: unknown): Promise<Response> {
  return fetch(`${daemon.url}${daemonPath(endpoint)}`, {
    method: "POST",
    headers: { ...bearer(daemon.info.token), ...json },
    body: JSON.stringify(body),
  });
}

describe("store delivery and acknowledgement marks", () => {
  it("marks events delivered and acknowledged, keeps the first deliveredAt, and persists across reopen", async () => {
    let store = await openStore();
    const item = await store.create(plainDraft);
    const key = feedbackEventKey(item.id);
    const announced: Feedback[] = [];

    setClock("2026-11-05T10:01:00.000Z");
    const firstDelivery = await store.markDelivered([{ feedbackId: item.id, key }], "agent-a", {
      announce: (feedback) => announced.push(feedback),
    });
    expect(firstDelivery).toEqual([
      { feedbackId: item.id, key, delivery: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-a" } },
    ]);
    expect(announced).toHaveLength(1);
    expect(pendingEventKeys(announced[0]!)).toEqual([key]);

    // Delivering the same key again to the same agent is a no-op: first deliveredAt kept, no second announce.
    setClock("2026-11-05T10:02:00.000Z");
    const repeatSameAgent = await store.markDelivered([{ feedbackId: item.id, key }], "agent-a", {
      announce: (feedback) => announced.push(feedback),
    });
    expect(repeatSameAgent).toEqual(firstDelivery);
    expect(announced).toHaveLength(1);
    expect((await store.get(item.id)).updatedAt).toBe("2026-11-05T10:01:00.000Z");

    // Delivering to a second agent keeps the first deliveredAt and updates deliveredTo.
    setClock("2026-11-05T10:03:00.000Z");
    const secondAgent = await store.markDelivered([{ feedbackId: item.id, key }], "agent-b", {
      announce: (feedback) => announced.push(feedback),
    });
    expect(secondAgent).toEqual([
      { feedbackId: item.id, key, delivery: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-b" } },
    ]);
    expect(announced).toHaveLength(2);
    expect(announced[1]?.updatedAt).toBe("2026-11-05T10:03:00.000Z");

    // Reopening the store keeps the delivery record and leaves the thread pending.
    store = await reopenStore(store);
    const afterReopen = await store.get(item.id);
    expect(afterReopen.delivery).toEqual({
      [key]: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-b" },
    });
    expect(pendingEventKeys(afterReopen)).toEqual([key]);

    // Acknowledging clears the key and preserves deliveredAt and deliveredTo; a second call is a no-op.
    setClock("2026-11-05T10:04:00.000Z");
    const acked = await store.acknowledge([{ feedbackId: item.id, key }], {
      announce: (feedback) => announced.push(feedback),
    });
    expect(acked).toEqual([
      {
        feedbackId: item.id,
        key,
        delivery: {
          deliveredAt: "2026-11-05T10:01:00.000Z",
          deliveredTo: "agent-b",
          acknowledgedAt: "2026-11-05T10:04:00.000Z",
        },
      },
    ]);
    expect(announced).toHaveLength(3);
    expect(pendingEventKeys(announced[2]!)).toEqual([]);

    setClock("2026-11-05T10:05:00.000Z");
    const ackedAgain = await store.acknowledge([{ feedbackId: item.id, key }], {
      announce: (feedback) => announced.push(feedback),
    });
    expect(ackedAgain).toEqual(acked);
    expect(announced).toHaveLength(3);
  });

  it("allows acknowledging an event that was never marked delivered, and supports null deliveredTo", async () => {
    const store = await openStore();
    const first = await store.create(plainDraft);
    const second = await store.create(chooseVariantDraft);
    const firstKey = feedbackEventKey(first.id);
    const secondKey = feedbackEventKey(second.id);

    setClock("2026-11-05T10:01:00.000Z");
    const acked = await store.acknowledge([{ feedbackId: first.id, key: firstKey }]);
    expect(acked).toEqual([{ feedbackId: first.id, key: firstKey, delivery: { acknowledgedAt: "2026-11-05T10:01:00.000Z" } }]);
    expect(pendingEventKeys(await store.get(first.id))).toEqual([]);

    setClock("2026-11-05T10:02:00.000Z");
    const delivered = await store.markDelivered([{ feedbackId: second.id, key: secondKey }], null);
    expect(delivered).toEqual([
      { feedbackId: second.id, key: secondKey, delivery: { deliveredAt: "2026-11-05T10:02:00.000Z", deliveredTo: null } },
    ]);
    expect(pendingEventKeys(await store.get(second.id))).toEqual([secondKey]);
  });

  it("groups multi-item events into one write per item, deduplicates output, and skips missing or non-event keys", async () => {
    const store = await openStore();
    const first = await store.create(plainDraft);
    const second = await store.create(chooseVariantDraft);
    const withReplies = await store.reply(first.id, { author: agentAuthor, text: "Looking" });
    const withUserReply = await store.reply(first.id, { author: userAuthor, text: "One more thing" });
    const agentReplyKey = replyEventKey(withReplies.replies[0]!.id);
    const userReplyKey = replyEventKey(withUserReply.replies[1]!.id);
    const firstKey = feedbackEventKey(first.id);
    const secondKey = feedbackEventKey(second.id);

    const announcedIds: string[] = [];
    setClock("2026-11-05T10:01:00.000Z");
    const marked = await store.markDelivered(
      [
        { feedbackId: first.id, key: firstKey },
        { feedbackId: "fb_missing", key: "feedback:fb_missing" },
        { feedbackId: second.id, key: secondKey },
        { feedbackId: first.id, key: userReplyKey },
        { feedbackId: first.id, key: firstKey },
        { feedbackId: first.id, key: agentReplyKey },
        { feedbackId: first.id, key: "reply:rp_unknown" },
      ],
      "agent-a",
      { announce: (feedback) => announcedIds.push(feedback.id) },
    );

    expect(announcedIds).toEqual([first.id, second.id]);
    expect(marked.map((entry) => [entry.feedbackId, entry.key])).toEqual([
      [first.id, firstKey],
      [second.id, secondKey],
      [first.id, userReplyKey],
    ]);
    // Both events of `first` were written in one turn with one timestamp; `second` received a monotonic timestamp.
    expect(marked[0]!.delivery.deliveredAt).toBe(marked[2]!.delivery.deliveredAt);
    expect(Date.parse(marked[1]!.delivery.deliveredAt!)).toBeGreaterThanOrEqual(Date.parse(marked[0]!.delivery.deliveredAt!));
    expect(Object.keys((await store.get(first.id)).delivery ?? {})).toEqual([firstKey, userReplyKey]);

    // All-missing request succeeds with an empty list and no announce.
    expect(await store.acknowledge([{ feedbackId: "fb_missing", key: "feedback:fb_missing" }])).toEqual([]);
  });

  it("persists a legacy handled item's implied acknowledgement until the item is reopened", async () => {
    let store = await openStore();
    const item = await store.create(plainDraft);
    setClock("2026-11-05T10:01:00.000Z");
    const done = await store.setStatus(item.id, "done");
    const recordPath = feedbackRecordPath(root, item.id);
    const raw = JSON.parse(await readFile(recordPath, "utf8")) as Record<string, unknown>;
    raw.labels = ["triage"];
    raw.delivery = "legacy-foreign-value";
    await writeFile(recordPath, JSON.stringify(raw));

    store = await reopenStore(store);
    const firstKey = feedbackEventKey(item.id);
    expect(pendingEventKeys(await store.get(item.id))).toEqual([]);

    // Confirming a legacy handled item persists its implied acknowledgement timestamp and announces the update.
    setClock("2026-11-05T10:02:00.000Z");
    const announced: Feedback[] = [];
    const acked = await store.acknowledge([{ feedbackId: item.id, key: firstKey }], {
      announce: (feedback) => announced.push(feedback),
    });
    expect(acked).toEqual([{ feedbackId: item.id, key: firstKey, delivery: { acknowledgedAt: done.updatedAt } }]);
    expect(announced).toHaveLength(1);
    const onDisk = JSON.parse(await readFile(recordPath, "utf8")) as Record<string, unknown>;
    expect(onDisk.labels).toEqual(["triage"]);
    expect(onDisk.delivery).toEqual({ [firstKey]: { acknowledgedAt: done.updatedAt } });

    // A second acknowledgement is now a no-op with no second announcement.
    setClock("2026-11-05T10:03:00.000Z");
    const ackAgain = await store.acknowledge([{ feedbackId: item.id, key: firstKey }], {
      announce: (feedback) => announced.push(feedback),
    });
    expect(ackAgain).toEqual(acked);
    expect(announced).toHaveLength(1);

    // Reopening makes the original feedback pending again.
    setClock("2026-11-05T10:04:00.000Z");
    const reopened = await store.setStatus(item.id, "open");
    expect(pendingEventKeys(reopened)).toEqual([firstKey]);
    expect(feedbackDelivery(reopened)).toEqual({ [firstKey]: {} });
  });

  it("persists prior delivery state on user replies for both legacy handled and open items", async () => {
    const store = await openStore();

    // Legacy done item with no delivery record: a user reply preserves the prior acknowledgement and makes only the reply pending.
    const legacyDone = await store.create(plainDraft);
    setClock("2026-11-05T10:01:00.000Z");
    const done = await store.setStatus(legacyDone.id, "done");
    const doneKey = feedbackEventKey(legacyDone.id);
    setClock("2026-11-05T10:02:00.000Z");
    const doneReplied = await store.reply(legacyDone.id, { author: userAuthor, text: "Please also check mobile." });
    const doneReplyKey = replyEventKey(doneReplied.replies[0]!.id);
    expect(pendingEventKeys(doneReplied)).toEqual([doneReplyKey]);
    expect(feedbackDelivery(doneReplied)).toEqual({
      [doneKey]: { acknowledgedAt: done.updatedAt },
      [doneReplyKey]: {},
    });

    // Open item with no delivery record: a user reply persists the prior delivery state so marking the item done
    // before the agent sees the reply does not implicitly acknowledge the unseen reply.
    setClock("2026-11-05T10:03:00.000Z");
    const openItem = await store.create(plainDraft);
    const openKey = feedbackEventKey(openItem.id);
    setClock("2026-11-05T10:04:00.000Z");
    const openReplied = await store.reply(openItem.id, { author: userAuthor, text: "Also check dark mode." });
    const openReplyKey = replyEventKey(openReplied.replies[0]!.id);
    expect(openReplied.delivery).toEqual({ [openKey]: {} });

    setClock("2026-11-05T10:05:00.000Z");
    const closedWithoutSeeingReply = await store.setStatus(openItem.id, "done");
    expect(pendingEventKeys(closedWithoutSeeingReply)).toEqual([openKey, openReplyKey]);

    setClock("2026-11-05T10:06:00.000Z");
    await store.acknowledge([{ feedbackId: openItem.id, key: openKey }]);
    expect(pendingEventKeys(await store.get(openItem.id))).toEqual([openReplyKey]);
  });

  it.each(["mark", "reply"] as const)("keeps unrelated entries when a first %s records delivery", async (action) => {
    const store = await openStore();
    const item = await store.create(plainDraft);
    const done = await store.setStatus(item.id, "done");
    const key = feedbackEventKey(item.id);
    setClock("2026-11-05T10:01:00.000Z");
    const reservedKey = replyEventKey(formatId("reply", { ms: clockMs, sequence: 0 }));
    const kept = { [reservedKey]: { acknowledgedAt: done.updatedAt, extra: { count: 1 } } };
    const file = feedbackRecordPath(root, item.id);
    const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...raw, delivery: { ...kept, legacy: "old metadata" } }));
    expect((await store.get(item.id)).delivery).toBeUndefined();

    if (action === "mark") {
      const [marked] = await store.markDelivered([{ feedbackId: item.id, key }], "agent-a");
      expect(marked?.delivery).toMatchObject({ acknowledgedAt: done.updatedAt, deliveredTo: "agent-a" });
    } else {
      const replied = await store.reply(item.id, { author: userAuthor, text: "Please check mobile." });
      const newKey = replyEventKey(replied.replies[0]!.id);
      expect(newKey).not.toBe(reservedKey);
      expect(pendingEventKeys(replied)).toEqual([newKey]);
    }

    const stored = JSON.parse(await readFile(file, "utf8")) as { delivery: Record<string, unknown> };
    expect(stored.delivery).toEqual({ ...kept, ...(await store.get(item.id)).delivery });
  });

  it("keeps unknown fields inside delivery entries and unrelated well-formed entries when marking delivery", async () => {
    let store = await openStore();
    const item = await store.create(plainDraft);
    const withAgentReply = await store.reply(item.id, { author: agentAuthor, text: "Checking" });
    const withUserReply = await store.reply(item.id, { author: userAuthor, text: "One more note" });
    const firstKey = feedbackEventKey(item.id);
    const agentReplyKey = replyEventKey(withAgentReply.replies[0]!.id);
    const userReplyKey = replyEventKey(withUserReply.replies[1]!.id);

    setClock("2026-11-05T10:01:00.000Z");
    await store.markDelivered([{ feedbackId: item.id, key: firstKey }], "agent-a");

    const recordPath = feedbackRecordPath(root, item.id);
    const raw = JSON.parse(await readFile(recordPath, "utf8")) as Record<string, unknown>;
    raw.labels = ["triage"];
    raw.delivery = {
      [firstKey]: {
        deliveredAt: "2026-11-05T10:01:00.000Z",
        deliveredTo: "agent-a",
        seenCount: 2,
        meta: { origin: "future-v1" },
      },
      [userReplyKey]: {
        deliveredAt: "2026-11-05T10:01:00.000Z",
        deliveredTo: "agent-a",
        extra: "keep-on-untouched-entry",
      },
      [agentReplyKey]: {
        deliveredAt: "2026-11-05T10:01:00.000Z",
        deliveredTo: "agent-a",
        note: "non-event-entry",
      },
    };
    await writeFile(recordPath, JSON.stringify(raw));

    store = await reopenStore(store);
    setClock("2026-11-05T10:02:00.000Z");
    const acked = await store.acknowledge([{ feedbackId: item.id, key: firstKey }]);
    expect(acked).toEqual([
      {
        feedbackId: item.id,
        key: firstKey,
        delivery: {
          deliveredAt: "2026-11-05T10:01:00.000Z",
          deliveredTo: "agent-a",
          acknowledgedAt: "2026-11-05T10:02:00.000Z",
        },
      },
    ]);

    const onDisk = JSON.parse(await readFile(recordPath, "utf8")) as {
      labels?: unknown;
      delivery?: Record<string, Record<string, unknown>>;
    };
    expect(onDisk.labels).toEqual(["triage"]);
    expect(onDisk.delivery).toEqual({
      [firstKey]: {
        deliveredAt: "2026-11-05T10:01:00.000Z",
        deliveredTo: "agent-a",
        acknowledgedAt: "2026-11-05T10:02:00.000Z",
        seenCount: 2,
        meta: { origin: "future-v1" },
      },
      [userReplyKey]: {
        deliveredAt: "2026-11-05T10:01:00.000Z",
        deliveredTo: "agent-a",
        extra: "keep-on-untouched-entry",
      },
      [agentReplyKey]: {
        deliveredAt: "2026-11-05T10:01:00.000Z",
        deliveredTo: "agent-a",
        note: "non-event-entry",
      },
    });
  });

  it("finishes pending directory sync and announcement on retry after a failed flush without losing the original timestamp", async () => {
    const store = await openStore();
    const item = await store.create(plainDraft);
    const key = feedbackEventKey(item.id);
    const itemDirPattern = new RegExp(`[/\\\\]feedback[/\\\\]${item.id}$`);

    // Case 1: rename succeeds, directory sync fails, announcement runs once the change is visible; retry must finish
    // the directory sync before confirming and keeps the original timestamp without a duplicate announcement.
    const announced: Feedback[] = [];
    setClock("2026-11-05T10:01:00.000Z");
    disk.failFlushOf = itemDirPattern;
    await expect(
      store.markDelivered([{ feedbackId: item.id, key }], "agent-a", {
        announce: (feedback) => announced.push(feedback),
      }),
    ).rejects.toMatchObject({ code: "EIO" });
    expect(disk.failFlushOf).toBeNull();
    expect(announced).toHaveLength(1);
    expect(announced[0]?.delivery?.[key]).toEqual({ deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-a" });

    // A retry while directory sync still fails must fail again rather than confirm an unflushed mark.
    setClock("2026-11-05T10:02:00.000Z");
    disk.failFlushOf = itemDirPattern;
    await expect(
      store.markDelivered([{ feedbackId: item.id, key }], "agent-a", {
        announce: (feedback) => announced.push(feedback),
      }),
    ).rejects.toMatchObject({ code: "EIO" });
    expect(disk.failFlushOf).toBeNull();
    expect(announced).toHaveLength(1);

    // Once directory sync succeeds, the retry confirms with the original timestamp and does not double-announce.
    setClock("2026-11-05T10:03:00.000Z");
    const confirmed = await store.markDelivered([{ feedbackId: item.id, key }], "agent-a", {
      announce: (feedback) => announced.push(feedback),
    });
    expect(confirmed).toEqual([
      { feedbackId: item.id, key, delivery: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-a" } },
    ]);
    expect(announced).toHaveLength(1);

    // Case 2: first attempt fails directory sync without announcing (no announce callback); retry completes sync and
    // announces the visible change with the original acknowledgement timestamp.
    setClock("2026-11-05T10:04:00.000Z");
    disk.failFlushOf = itemDirPattern;
    await expect(store.acknowledge([{ feedbackId: item.id, key }])).rejects.toMatchObject({ code: "EIO" });
    expect(disk.failFlushOf).toBeNull();

    setClock("2026-11-05T10:05:00.000Z");
    const ackAnnounced: Feedback[] = [];
    const ackConfirmed = await store.acknowledge([{ feedbackId: item.id, key }], {
      announce: (feedback) => ackAnnounced.push(feedback),
    });
    expect(ackConfirmed).toEqual([
      {
        feedbackId: item.id,
        key,
        delivery: {
          deliveredAt: "2026-11-05T10:01:00.000Z",
          deliveredTo: "agent-a",
          acknowledgedAt: "2026-11-05T10:04:00.000Z",
        },
      },
    ]);
    expect(ackAnnounced).toHaveLength(1);
    expect(ackAnnounced[0]?.delivery?.[key]?.acknowledgedAt).toBe("2026-11-05T10:04:00.000Z");

    // A further retry after both sync and announcement completed is a no-op.
    setClock("2026-11-05T10:06:00.000Z");
    expect(
      await store.acknowledge([{ feedbackId: item.id, key }], {
        announce: (feedback) => ackAnnounced.push(feedback),
      }),
    ).toEqual(ackConfirmed);
    expect(ackAnnounced).toHaveLength(1);

    // Case 3: if announce throws after the write is visible, a retry announces it without losing the original timestamp.
    const secondItem = await store.create(plainDraft);
    const secondKey = feedbackEventKey(secondItem.id);
    let failAnnounce = true;
    const secondAnnounced: Feedback[] = [];
    const announceSecond = (feedback: Feedback) => {
      if (failAnnounce) throw new Error("test announcement failure");
      secondAnnounced.push(feedback);
    };
    setClock("2026-11-05T10:07:00.000Z");
    await expect(
      store.markDelivered([{ feedbackId: secondItem.id, key: secondKey }], "agent-a", { announce: announceSecond }),
    ).rejects.toThrow("test announcement failure");

    failAnnounce = false;
    setClock("2026-11-05T10:08:00.000Z");
    const secondConfirmed = await store.markDelivered([{ feedbackId: secondItem.id, key: secondKey }], "agent-a", {
      announce: announceSecond,
    });
    expect(secondConfirmed).toEqual([
      {
        feedbackId: secondItem.id,
        key: secondKey,
        delivery: { deliveredAt: "2026-11-05T10:07:00.000Z", deliveredTo: "agent-a" },
      },
    ]);
    expect(secondAnnounced).toHaveLength(1);
  });

  it("flushes the item's directory after a restart before confirming a mark an earlier store left unflushed", async () => {
    let store = await openStore();
    const item = await store.create(plainDraft);
    const events = [{ feedbackId: item.id, key: feedbackEventKey(item.id) }];
    const itemDirPattern = new RegExp(`[/\\\\]feedback[/\\\\]${item.id}$`);

    const marks = [
      { at: "2026-11-05T10:01:00.000Z", mark: () => store.markDelivered(events, "agent-a") },
      { at: "2026-11-05T10:11:00.000Z", mark: () => store.acknowledge(events) },
    ];
    for (const { at, mark } of marks) {
      // The mark is renamed into place, its directory sync fails, and the store stops before any retry.
      setClock(at);
      disk.failFlushOf = itemDirPattern;
      await expect(mark()).rejects.toMatchObject({ code: "EIO" });
      store = await reopenStore(store);
      const visible = (await store.get(item.id)).delivery;

      // The new store sees the mark, but must not confirm it while the directory still cannot be synced.
      setClock("2026-11-05T10:20:00.000Z");
      disk.failFlushOf = itemDirPattern;
      await expect(mark()).rejects.toMatchObject({ code: "EIO" });
      expect(disk.failFlushOf).toBeNull();

      // Once the sync succeeds, the retry confirms the mark with its original timestamp.
      const confirmed = await mark();
      expect(confirmed).toEqual([{ ...events[0], delivery: visible?.[events[0]!.key] }]);
      expect(Object.values(confirmed[0]!.delivery)).toContain(at);

      // Flushed once by this store, a further retry needs no sync: the armed failure is not reached.
      disk.failFlushOf = itemDirPattern;
      expect(await mark()).toEqual(confirmed);
      expect(disk.failFlushOf).toBe(itemDirPattern);
      disk.failFlushOf = null;
    }
  });

  it("flushes the feedback folder before confirming a mark on an item whose creation could not flush it", async () => {
    const store = await openStore();
    const feedbackFolder = /[/\\]feedback$/;
    const announced: Feedback[] = [];
    const announce = (feedback: Feedback) => announced.push(feedback);
    const marks = [
      (events: EventRef[]) => store.markDelivered(events, "agent-a", { announce }),
      (events: EventRef[]) => store.acknowledge(events, { announce }),
    ];
    for (const [index, mark] of marks.entries()) {
      // The item is visible, but its name in the feedback folder is not flushed.
      disk.failFlushOf = feedbackFolder;
      await expect(store.create(plainDraft)).rejects.toMatchObject({ code: "EIO" });
      expect(disk.failFlushOf).toBeNull();
      const item = (await store.list()).at(-1)!;
      expect(await store.list()).toHaveLength(index + 1);
      const events = [{ feedbackId: item.id, key: feedbackEventKey(item.id) }];

      // Neither the first mark nor a retry is confirmed while the folder still cannot be flushed.
      announced.length = 0;
      const at = new Date(clockMs + 60_000).toISOString();
      setClock(at);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        disk.failFlushOf = feedbackFolder;
        await expect(mark(events)).rejects.toMatchObject({ code: "EIO" });
        expect(disk.failFlushOf).toBeNull();
        clockMs += 60_000;
      }

      // Once the flush succeeds, the mark is confirmed with its original timestamp, announced only once.
      const confirmed = await mark(events);
      expect(confirmed).toHaveLength(1);
      expect(Object.values(confirmed[0]!.delivery)).toContain(at);
      expect(announced).toHaveLength(1);

      // Flushed now, a further retry needs no sync: the armed failure is not reached.
      disk.failFlushOf = feedbackFolder;
      expect(await mark(events)).toEqual(confirmed);
      expect(disk.failFlushOf).toBe(feedbackFolder);
      disk.failFlushOf = null;
    }
  });

  it("serializes concurrent acknowledgements and delivery marks through the single write queue", async () => {
    const store = await openStore();
    const item = await store.create(plainDraft);
    const key = feedbackEventKey(item.id);
    const announced: Feedback[] = [];

    setClock("2026-11-05T10:01:00.000Z");
    await store.markDelivered([{ feedbackId: item.id, key }], "agent-a");

    setClock("2026-11-05T10:02:00.000Z");
    const [first, second, third] = await Promise.all([
      store.acknowledge([{ feedbackId: item.id, key }], { announce: (feedback) => announced.push(feedback) }),
      store.acknowledge([{ feedbackId: item.id, key }], { announce: (feedback) => announced.push(feedback) }),
      store.markDelivered([{ feedbackId: item.id, key }], "agent-b", { announce: (feedback) => announced.push(feedback) }),
    ]);

    expect(first).toEqual(second);
    expect(first[0]?.delivery.acknowledgedAt).toBeDefined();
    expect(third[0]?.delivery).toEqual({
      deliveredAt: "2026-11-05T10:01:00.000Z",
      deliveredTo: "agent-b",
      acknowledgedAt: first[0]?.delivery.acknowledgedAt,
    });
    // One announce for the first acknowledgement, none for the duplicate, one for agent-b's deliveredTo update.
    expect(announced).toHaveLength(2);
    const final = await store.get(item.id);
    expect(final.delivery?.[key]).toEqual(third[0]?.delivery);
    expect(pendingEventKeys(final)).toEqual([]);
  });

  it("keeps the store clock monotonic past delivery timestamps after reopening with a lagging wall clock", async () => {
    let store = await openStore();
    const item = await store.create(plainDraft);
    const key = feedbackEventKey(item.id);

    setClock("2026-11-05T10:10:00.000Z");
    const delivered = await store.markDelivered([{ feedbackId: item.id, key }], "agent-a");
    // Reopen with the wall clock stepped backwards by 5 minutes.
    setClock("2026-11-05T10:05:00.000Z");
    store = await reopenStore(store);
    const acked = await store.acknowledge([{ feedbackId: item.id, key }]);
    expect(Date.parse(acked[0]!.delivery.acknowledgedAt!)).toBeGreaterThanOrEqual(
      Date.parse(delivered[0]!.delivery.deliveredAt!),
    );
  });

  it("refuses invalid delivery requests and writes to a closed store", async () => {
    const store = await openStore();
    const item = await store.create(plainDraft);
    const ref = { feedbackId: item.id, key: feedbackEventKey(item.id) };

    await expect(store.markDelivered([], "agent-a")).rejects.toMatchObject({ code: "invalid_message" });
    await expect(store.acknowledge([])).rejects.toMatchObject({ code: "invalid_message" });
    await expect(store.markDelivered([ref], "")).rejects.toMatchObject({ code: "invalid_message" });
    await expect(store.acknowledge([{ feedbackId: item.id, key: "feedback:fb_other" }])).rejects.toMatchObject({
      code: "invalid_message",
    });
    const tooMany = Array.from({ length: MAX_DELIVERY_EVENTS + 1 }, (_, index) => ({
      feedbackId: item.id,
      key: `reply:rp_${index}`,
    }));
    await expect(store.acknowledge(tooMany)).rejects.toMatchObject({ code: "invalid_message" });

    await store.close();
    await expect(store.markDelivered([ref], "agent-a")).rejects.toMatchObject({ code: "store_closed" });
    await expect(store.acknowledge([ref])).rejects.toMatchObject({ code: "store_closed" });
  });
});

describe("daemon delivery routes", () => {
  it("advertises the delivery feature and keeps a delivered thread pending across a daemon restart (Acceptance 5)", async () => {
    const firstDaemon = await startTestDaemon();
    expect(firstDaemon.info.features).toContain("delivery");

    const item = await createOverHttp(firstDaemon);
    const key = feedbackEventKey(item.id);
    const stream = await openEvents(firstDaemon);

    setClock("2026-11-05T10:01:00.000Z");
    const deliveredResponse = await postDelivery(firstDaemon, "markDelivered", {
      schemaVersion: SCHEMA_VERSION,
      events: [{ feedbackId: item.id, key }],
      deliveredTo: "agent-a",
    });
    expect(deliveredResponse.status).toBe(200);
    const delivered = parseMessage(markDeliveredResponseSchema, await deliveredResponse.json(), "markDelivered");
    expect(delivered.events).toEqual([
      { feedbackId: item.id, key, delivery: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-a" } },
    ]);

    const event = await stream.next();
    expect(event).toMatchObject({
      schemaVersion: SCHEMA_VERSION,
      type: "feedback.updated",
      feedback: {
        id: item.id,
        delivery: { [key]: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-a" } },
      },
    });

    stream.close();
    await firstDaemon.close();
    daemons.length = 0;

    // Restart the daemon on the same store before acknowledgement.
    const secondDaemon = await startTestDaemon();
    expect(secondDaemon.info.token).not.toBe(firstDaemon.info.token);

    const fetched = await fetch(`${secondDaemon.url}${daemonPath("getFeedback", { feedbackId: item.id })}`, {
      headers: bearer(secondDaemon.info.token),
    });
    expect(fetched.status).toBe(200);
    const reloaded = parseMessage(feedbackSchema, await fetched.json(), "reloaded feedback");
    expect(reloaded.delivery).toEqual({
      [key]: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-a" },
    });
    expect(pendingEventKeys(reloaded)).toEqual([key]);

    const listed = await fetch(`${secondDaemon.url}${daemonPath("listFeedback")}`, {
      headers: bearer(secondDaemon.info.token),
    });
    expect(listed.status).toBe(200);
    const listBody = parseMessage(feedbackListResponseSchema, await listed.json(), "feedback list");
    expect(pendingEventKeys(listBody.items[0]!)).toEqual([key]);

    // Acknowledge on the restarted daemon and verify feedback.updated is published.
    const restartedStream = await openEvents(secondDaemon);
    setClock("2026-11-05T10:05:00.000Z");
    const ackResponse = await postDelivery(secondDaemon, "acknowledge", {
      schemaVersion: SCHEMA_VERSION,
      events: [{ feedbackId: item.id, key }],
    });
    expect(ackResponse.status).toBe(200);
    const acked = parseMessage(acknowledgeResponseSchema, await ackResponse.json(), "acknowledge");
    expect(acked.events).toEqual([
      {
        feedbackId: item.id,
        key,
        delivery: {
          deliveredAt: "2026-11-05T10:01:00.000Z",
          deliveredTo: "agent-a",
          acknowledgedAt: "2026-11-05T10:05:00.000Z",
        },
      },
    ]);
    const ackEvent = await restartedStream.next();
    expect(ackEvent).toMatchObject({
      type: "feedback.updated",
      feedback: {
        id: item.id,
        delivery: {
          [key]: {
            deliveredAt: "2026-11-05T10:01:00.000Z",
            deliveredTo: "agent-a",
            acknowledgedAt: "2026-11-05T10:05:00.000Z",
          },
        },
      },
    });
    expect(pendingEventKeys((ackEvent as { feedback: Feedback }).feedback)).toEqual([]);
  });

  it("keeps the first deliveredAt when delivered twice and publishes feedback.updated only on actual change (Acceptance 6)", async () => {
    const daemon = await startTestDaemon();
    const item = await createOverHttp(daemon);
    const key = feedbackEventKey(item.id);
    const stream = await openEvents(daemon);

    setClock("2026-11-05T10:01:00.000Z");
    const first = parseMessage(
      markDeliveredResponseSchema,
      await (await postDelivery(daemon, "markDelivered", {
        schemaVersion: SCHEMA_VERSION,
        events: [{ feedbackId: item.id, key }],
        deliveredTo: "agent-a",
      })).json(),
      "first delivery",
    );
    expect((await stream.next()).type).toBe("feedback.updated");

    // Same agent again: keeps first deliveredAt and publishes no second feedback.updated.
    setClock("2026-11-05T10:02:00.000Z");
    const second = parseMessage(
      markDeliveredResponseSchema,
      await (await postDelivery(daemon, "markDelivered", {
        schemaVersion: SCHEMA_VERSION,
        events: [{ feedbackId: item.id, key }],
        deliveredTo: "agent-a",
      })).json(),
      "repeat delivery",
    );
    expect(second).toEqual(first);
    await expect(stream.next(250)).rejects.toThrow("No daemon event arrived");

    // Different agent: keeps first deliveredAt, updates deliveredTo, and publishes feedback.updated.
    setClock("2026-11-05T10:03:00.000Z");
    const third = parseMessage(
      markDeliveredResponseSchema,
      await (await postDelivery(daemon, "markDelivered", {
        schemaVersion: SCHEMA_VERSION,
        events: [{ feedbackId: item.id, key }],
        deliveredTo: "agent-b",
      })).json(),
      "second agent delivery",
    );
    expect(third.events).toEqual([
      { feedbackId: item.id, key, delivery: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-b" } },
    ]);
    expect(await stream.next()).toMatchObject({
      type: "feedback.updated",
      feedback: {
        id: item.id,
        delivery: { [key]: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-b" } },
      },
    });
  });

  it("handles two agents acknowledging the same thread at once without write error and with one consistent record (Acceptance 7)", async () => {
    const daemon = await startTestDaemon();
    const item = await createOverHttp(daemon);
    const key = feedbackEventKey(item.id);
    const stream = await openEvents(daemon);

    setClock("2026-11-05T10:01:00.000Z");
    const payload = { schemaVersion: SCHEMA_VERSION, events: [{ feedbackId: item.id, key }] };
    const [responseA, responseB] = await Promise.all([
      postDelivery(daemon, "acknowledge", payload),
      postDelivery(daemon, "acknowledge", payload),
    ]);
    expect(responseA.status).toBe(200);
    expect(responseB.status).toBe(200);
    const bodyA = parseMessage(acknowledgeResponseSchema, await responseA.json(), "ack A");
    const bodyB = parseMessage(acknowledgeResponseSchema, await responseB.json(), "ack B");
    expect(bodyA).toEqual(bodyB);
    expect(bodyA.events).toHaveLength(1);
    expect(bodyA.events[0]?.delivery.acknowledgedAt).toBe("2026-11-05T10:01:00.000Z");

    // Only the first write changed delivery, so only one feedback.updated is published.
    expect(await stream.next()).toMatchObject({
      type: "feedback.updated",
      feedback: { id: item.id, delivery: { [key]: { acknowledgedAt: "2026-11-05T10:01:00.000Z" } } },
    });
    await expect(stream.next(250)).rejects.toThrow("No daemon event arrived");

    const stored = parseMessage(
      feedbackSchema,
      await (await fetch(`${daemon.url}${daemonPath("getFeedback", { feedbackId: item.id })}`, {
        headers: bearer(daemon.info.token),
      })).json(),
      "stored feedback",
    );
    expect(stored.delivery).toEqual({ [key]: { acknowledgedAt: "2026-11-05T10:01:00.000Z" } });
    expect(pendingEventKeys(stored)).toEqual([]);
  });

  it("enforces token auth, origin checks, and request validation on delivery routes", async () => {
    const daemon = await startTestDaemon();
    const item = await createOverHttp(daemon);
    const key = feedbackEventKey(item.id);

    for (const endpoint of ["markDelivered", "acknowledge"] as const) {
      const noToken = await fetch(`${daemon.url}${daemonPath(endpoint)}`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, events: [{ feedbackId: item.id, key }], deliveredTo: null }),
      });
      expect(noToken.status, endpoint).toBe(401);

      const evilOrigin = await send(daemon.info, {
        method: "POST",
        path: daemonPath(endpoint),
        headers: { ...bearer(daemon.info.token), ...json, origin: "http://evil.example" },
        body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, events: [{ feedbackId: item.id, key }], deliveredTo: null }),
      });
      expect(evilOrigin.status, endpoint).toBe(403);

      const emptyEvents = await postDelivery(daemon, endpoint, {
        schemaVersion: SCHEMA_VERSION,
        events: [],
        ...(endpoint === "markDelivered" ? { deliveredTo: null } : {}),
      });
      expect(emptyEvents.status, endpoint).toBe(400);
      expect(await emptyEvents.json()).toMatchObject({ error: { code: "invalid_request" } });

      const futureVersion = await postDelivery(daemon, endpoint, {
        schemaVersion: 3,
        events: [{ feedbackId: item.id, key }],
        ...(endpoint === "markDelivered" ? { deliveredTo: null } : {}),
      });
      expect(futureVersion.status, endpoint).toBe(400);
      expect(await futureVersion.json()).toMatchObject({ error: { code: "unsupported_schema_version" } });
    }

    const stored = parseMessage(
      feedbackSchema,
      await (await fetch(`${daemon.url}${daemonPath("getFeedback", { feedbackId: item.id })}`, {
        headers: bearer(daemon.info.token),
      })).json(),
      "unchanged feedback",
    );
    expect(stored.delivery).toBeUndefined();
    expect(pendingEventKeys(stored)).toEqual([key]);
  });

  it("refuses HTTP 200 on retried delivery mark until the pending directory sync succeeds", async () => {
    const errors: unknown[] = [];
    const daemon = await startDaemon({
      projectRoot: root,
      now: () => clockMs,
      onError: (error) => errors.push(error),
    });
    daemons.push(daemon);

    const item = await createOverHttp(daemon);
    const key = feedbackEventKey(item.id);
    const stream = await openEvents(daemon);
    const itemDirPattern = new RegExp(`[/\\\\]feedback[/\\\\]${item.id}$`);
    const payload = {
      schemaVersion: SCHEMA_VERSION,
      events: [{ feedbackId: item.id, key }],
      deliveredTo: "agent-a",
    };

    // First attempt: rename makes the mark visible and announces feedback.updated, but sync fails -> HTTP 500.
    setClock("2026-11-05T10:01:00.000Z");
    disk.failFlushOf = itemDirPattern;
    const first = await postDelivery(daemon, "markDelivered", payload);
    expect(first.status).toBe(500);
    expect(disk.failFlushOf).toBeNull();
    expect(await stream.next()).toMatchObject({
      type: "feedback.updated",
      feedback: { id: item.id, delivery: { [key]: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-a" } } },
    });

    // Retry while sync still fails -> still HTTP 500, never confirming an unflushed mark.
    setClock("2026-11-05T10:02:00.000Z");
    disk.failFlushOf = itemDirPattern;
    const second = await postDelivery(daemon, "markDelivered", payload);
    expect(second.status).toBe(500);
    expect(disk.failFlushOf).toBeNull();

    // Retry once sync succeeds -> HTTP 200 with original timestamp and no duplicate feedback.updated.
    setClock("2026-11-05T10:03:00.000Z");
    const third = await postDelivery(daemon, "markDelivered", payload);
    expect(third.status).toBe(200);
    const confirmed = parseMessage(markDeliveredResponseSchema, await third.json(), "confirmed delivery");
    expect(confirmed.events).toEqual([
      { feedbackId: item.id, key, delivery: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-a" } },
    ]);
    await expect(stream.next(250)).rejects.toThrow("No daemon event arrived");
    expect(errors).toHaveLength(2);
  });
});

/** Rewrites an item's record on disk as `change` returns it, and gives back the bytes now stored. */
async function rewriteRecord(feedbackId: string, change: (raw: Record<string, unknown>) => Record<string, unknown>): Promise<Buffer> {
  const file = feedbackRecordPath(root, feedbackId);
  await writeFile(file, JSON.stringify(change(JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>)));
  return readFile(file);
}

async function storedRecord(feedbackId: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(feedbackRecordPath(root, feedbackId), "utf8")) as Record<string, unknown>;
}

/** The record as stored before delivery was recorded: `undefined` leaves the field out of the JSON. */
const withoutDelivery = (raw: Record<string, unknown>) => ({ ...raw, delivery: undefined });

describe("status changes with keepDelivery", () => {
  /** An open thread with a user reply, stored as before delivery was recorded. */
  async function legacyThread(store: FeedbackStore) {
    const item = await store.create(plainDraft);
    setClock("2026-11-05T10:01:00.000Z");
    const replied = await store.reply(item.id, { author: userAuthor, text: "Made-up reply nobody read" });
    const bytes = await rewriteRecord(item.id, withoutDelivery);
    expect((await store.get(item.id)).delivery).toBeUndefined();
    return { id: item.id, key: feedbackEventKey(item.id), replyKey: replyEventKey(replied.replies[0]!.id), bytes };
  }

  it("keepDelivery: keeps an unread user reply pending when an open thread is set to done", async () => {
    let store = await openStore();
    const { id, key, replyKey } = await legacyThread(store);

    setClock("2026-11-05T10:02:00.000Z");
    const done = await store.setStatus(id, "done", "open", { keepDelivery: true });
    expect(pendingEventKeys(done)).toEqual([key, replyKey]);
    expect(await storedRecord(id)).toMatchObject({ status: "done", updatedAt: "2026-11-05T10:02:00.000Z" });
    expect((await storedRecord(id)).delivery).toEqual({ [key]: {}, [replyKey]: {} });

    setClock("2026-11-05T10:03:00.000Z");
    await store.markDelivered([{ feedbackId: id, key }], "agent-a");
    store = await reopenStore(store);
    expect(pendingEventKeys(await store.get(id))).toEqual([key, replyKey]);
    expect(pendingEventKeys(await store.setStatus(id, "open"))).toEqual([key, replyKey]);
  });

  it("keepDelivery: keeps a done thread's events acknowledged at its earlier update when it is reopened", async () => {
    const store = await openStore();
    const { id, key, replyKey } = await legacyThread(store);
    setClock("2026-11-05T10:02:00.000Z");
    await store.setStatus(id, "done");

    setClock("2026-11-05T10:03:00.000Z");
    const working = await store.setStatus(id, "working", undefined, { keepDelivery: true });
    const acknowledged = { acknowledgedAt: "2026-11-05T10:02:00.000Z" };
    expect(pendingEventKeys(working)).toEqual([]);
    expect(await storedRecord(id)).toMatchObject({ status: "working", updatedAt: "2026-11-05T10:03:00.000Z" });
    expect((await storedRecord(id)).delivery).toEqual({ [key]: acknowledged, [replyKey]: acknowledged });
  });

  it("keepDelivery: leaves the file untouched when the expected status no longer holds or the status is already set", async () => {
    const store = await openStore();
    const { id } = await legacyThread(store);
    await store.setStatus(id, "archived");
    const before = await readFile(feedbackRecordPath(root, id));

    await expect(store.setStatus(id, "done", "open", { keepDelivery: true })).rejects.toMatchObject({ code: "status_changed" });
    expect((await readFile(feedbackRecordPath(root, id))).equals(before)).toBe(true);

    await store.setStatus(id, "archived", undefined, { keepDelivery: true });
    expect((await readFile(feedbackRecordPath(root, id))).equals(before)).toBe(true);
  });

  it("keepDelivery: leaves the file untouched when the record cannot be replaced", async () => {
    const store = await openStore();
    const { id, bytes } = await legacyThread(store);

    disk.failRenameTo = feedbackRecordPath(root, id);
    await expect(store.setStatus(id, "done", "open", { keepDelivery: true })).rejects.toMatchObject({ code: "EIO" });
    expect(disk.failRenameTo).toBeNull();
    expect((await readFile(feedbackRecordPath(root, id))).equals(bytes)).toBe(true);
    expect(await readdir(store.paths.tmpDirectory)).toEqual([]);
  });

  // The flush failure is handed in when the folder is opened, so these cases need no platform that can flush folders.
  describe.each([
    { again: "in the same store", reopen: false },
    { again: "after reopening the store", reopen: true },
  ])("when only the last flush fails and the call is made again $again", ({ reopen }) => {
    /** Sets `status` with a failing flush of the item's folder, and gives back the store for the next call. */
    async function setUnflushed(store: FeedbackStore, id: string, status: "done" | "working") {
      disk.failFlushOf = new RegExp(`[/\\\\]feedback[/\\\\]${id}$`);
      await expect(store.setStatus(id, status, undefined, { keepDelivery: true })).rejects.toMatchObject({ code: "EIO" });
      expect(disk.failFlushOf).toBeNull();
      return reopen ? reopenStore(store) : store;
    }

    it("keepDelivery: the new status and the unread reply stand together, and the same call changes nothing", async () => {
      let store = await openStore();
      const { id, key, replyKey } = await legacyThread(store);
      setClock("2026-11-05T10:02:00.000Z");
      store = await setUnflushed(store, id, "done");
      const stored = await storedRecord(id);
      expect(stored).toMatchObject({ status: "done", updatedAt: "2026-11-05T10:02:00.000Z" });
      expect(stored.delivery).toEqual({ [key]: {}, [replyKey]: {} });

      setClock("2026-11-05T10:03:00.000Z");
      const again = await store.setStatus(id, "done", undefined, { keepDelivery: true });
      expect(pendingEventKeys(again)).toEqual([key, replyKey]);
      await expect(store.setStatus(id, "done", "open", { keepDelivery: true })).rejects.toMatchObject({ code: "status_changed" });
      expect(await storedRecord(id)).toEqual(stored);

      await store.markDelivered([{ feedbackId: id, key }], "agent-a");
      store = await reopenStore(store);
      expect(pendingEventKeys(await store.get(id))).toEqual([key, replyKey]);
    });

    it("keepDelivery: another status keeps the unread reply pending", async () => {
      let store = await openStore();
      const { id, key, replyKey } = await legacyThread(store);
      store = await setUnflushed(store, id, "done");

      const working = await store.setStatus(id, "working", "done", { keepDelivery: true });
      expect(pendingEventKeys(working)).toEqual([key, replyKey]);
      expect(await storedRecord(id)).toMatchObject({ status: "working" });
      expect((await storedRecord(id)).delivery).toEqual({ [key]: {}, [replyKey]: {} });
    });

    it("keepDelivery: handled events keep their first acknowledgement time", async () => {
      let store = await openStore();
      const { id, key, replyKey } = await legacyThread(store);
      setClock("2026-11-05T10:02:00.000Z");
      await store.setStatus(id, "done");
      setClock("2026-11-05T10:03:00.000Z");
      store = await setUnflushed(store, id, "working");

      setClock("2026-11-05T10:04:00.000Z");
      await store.setStatus(id, "working", undefined, { keepDelivery: true });
      await store.setStatus(id, "done", "working", { keepDelivery: true });
      const acknowledged = { acknowledgedAt: "2026-11-05T10:02:00.000Z" };
      expect((await storedRecord(id)).delivery).toEqual({ [key]: acknowledged, [replyKey]: acknowledged });
    });
  });

  it.each(["done", "resolved", "archived"] as const)("reopening: makes everything in a %s item without a delivery record pending, storing none", async (status) => {
    const store = await openStore();
    const { id, key, replyKey } = await legacyThread(store);
    await store.setStatus(id, status);
    const reopened = await store.setStatus(id, "open", undefined, { keepDelivery: true });
    expect(pendingEventKeys(reopened)).toEqual([key, replyKey]);
    expect(await storedRecord(id)).not.toHaveProperty("delivery");
  });

  it("reopening: keeps a reply's acknowledgement and the first delivery, with entries the reader does not know", async () => {
    const store = await openStore();
    const { id, key, replyKey } = await legacyThread(store);
    const delivered = { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-a", seenCount: 2 };
    const acknowledged = { acknowledgedAt: "2026-11-05T10:01:00.000Z" };
    await rewriteRecord(id, (raw) => ({ ...raw, status: "done", delivery: { [key]: { ...delivered, ...acknowledged }, [replyKey]: acknowledged } }));
    expect(pendingEventKeys(await store.setStatus(id, "open"))).toEqual([key]);
    expect((await storedRecord(id)).delivery).toEqual({ [key]: delivered, [replyKey]: acknowledged });
  });

  it("acknowledge: leaves an original event pending whose item has another status than the agent saw", async () => {
    const store = await openStore();
    const { id, key, replyKey } = await legacyThread(store);
    await store.setStatus(id, "done", undefined, { keepDelivery: true });
    await store.setStatus(id, "open");
    const events = (seenStatus: "done" | "open") => [{ feedbackId: id, key, seenStatus }, { feedbackId: id, key: replyKey }];
    expect((await store.acknowledge(events("done"))).map((event) => event.key)).toEqual([replyKey]);
    expect(pendingEventKeys(await store.get(id))).toEqual([key]);
    expect((await store.acknowledge(events("open"))).map((event) => event.key)).toEqual([key, replyKey]);
    // An event already acknowledged is confirmed whatever status is named.
    const before = await storedRecord(id);
    expect((await store.acknowledge(events("done"))).map((event) => event.key)).toEqual([key, replyKey]);
    expect(await storedRecord(id)).toEqual(before);
  });

  it.each([
    { first: "done", second: undefined, pending: true },
    { first: "done", second: "open", pending: true },
    { first: undefined, second: "done", pending: false },
  ] as const)("acknowledge: uses the status of the first entry of a repeated event ($first, then $second)", async ({ first, second, pending }) => {
    const store = await openStore();
    const { id, key, replyKey } = await legacyThread(store);
    const entry = (seenStatus: "done" | "open" | undefined) => ({ feedbackId: id, key, ...(seenStatus ? { seenStatus } : {}) });
    const marked = await store.acknowledge([entry(first), entry(second)]);
    expect(marked.map((event) => event.key)).toEqual(pending ? [] : [key]);
    expect(pendingEventKeys(await store.get(id))).toEqual(pending ? [key, replyKey] : [replyKey]);
  });

  it.each([undefined, { keepDelivery: false }])("keepDelivery: stores no delivery record when it is not asked for (%j)", async (options) => {
    const store = await openStore();
    const { id } = await legacyThread(store);
    const before = await storedRecord(id);

    setClock("2026-11-05T10:02:00.000Z");
    await store.setStatus(id, "done", undefined, options);
    expect(await storedRecord(id)).toEqual({ ...before, status: "done", updatedAt: "2026-11-05T10:02:00.000Z" });
  });

  it("keepDelivery: leaves an existing delivery record unchanged, with entries the reader does not know", async () => {
    const store = await openStore();
    const { id, key } = await legacyThread(store);
    const delivery = {
      [key]: { deliveredAt: "2026-11-05T10:01:00.000Z", deliveredTo: "agent-a", seenCount: 2 },
      "reply:rp_made_up": { acknowledgedAt: "2026-11-05T10:01:00.000Z", note: "not an event of this thread" },
    };
    await rewriteRecord(id, (raw) => ({ ...raw, delivery }));

    await store.setStatus(id, "done", undefined, { keepDelivery: true });
    const stored = await storedRecord(id);
    expect(stored.status).toBe("done");
    expect(stored.delivery).toEqual(delivery);
  });

  it("keepDelivery: the daemon's status route keeps an unread user reply pending", async () => {
    let store = await openStore();
    const { id, key, replyKey } = await legacyThread(store);
    await store.close();

    const daemon = await startTestDaemon();
    const stream = await openEvents(daemon);
    const response = await fetch(`${daemon.url}${daemonPath("setStatus", { feedbackId: id })}`, {
      method: "POST",
      headers: { ...bearer(daemon.info.token), ...json },
      body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, status: "done", expectedStatus: "open", keepDelivery: true }),
    });
    expect(response.status).toBe(200);
    const done = parseMessage(feedbackSchema, await response.json(), "done feedback");
    expect(pendingEventKeys(done)).toEqual([key, replyKey]);
    expect(await stream.next()).toMatchObject({ type: "feedback.updated", feedback: { status: "done", delivery: { [key]: {}, [replyKey]: {} } } });
    expect(await storedRecord(id)).toMatchObject({ status: "done", delivery: { [key]: {}, [replyKey]: {} } });

    const marked = await postDelivery(daemon, "markDelivered", {
      schemaVersion: SCHEMA_VERSION,
      events: [{ feedbackId: id, key }],
      deliveredTo: "agent-a",
    });
    expect(marked.status).toBe(200);
    await daemon.close();
    store = await openStore();
    expect(pendingEventKeys(await store.setStatus(id, "open"))).toEqual([key, replyKey]);
  });
});
