import * as fs from "node:fs/promises";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import {
  DAEMON_FEATURES, feedbackEventKey, MAX_DELIVERY_EVENTS, pendingEventKeys, replyEventKey, type EventRef, type Feedback, type FeedbackDraft, type FeedbackStatus,
} from "@iterbar/core";
import { feedbackDirectoryPath, feedbackRecordPath, iterbarPaths } from "@iterbar/core/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunningDaemon } from "../daemon/index.js";
import { commentDraft } from "../store/test-support/helpers.js";
import { DAEMON_REQUEST_TIMEOUT_MS, DaemonClient } from "./daemon-client.js";
import { DeliveryMarks } from "./delivery.js";
import { useMcpProject } from "./test-support/agent.js";
import { ok, plainStatus, sendFeedback, userReply } from "./test-support/calls.js";
import { feedbackItem } from "./test-support/feedback.js";

/** Paths whose next replacement or folder flush fails once. */
const disk = vi.hoisted(() => ({ failReplacing: "", failFlushing: "" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  const failOnce = (hook: keyof typeof disk, path: unknown) => {
    if (disk[hook] !== path) return;
    disk[hook] = "";
    throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
  };
  return {
    ...actual,
    rename: (async (from, to) => {
      failOnce("failReplacing", to);
      return actual.rename(from, to);
    }) as typeof actual.rename,
    open: (async (path, flags, mode) => {
      if (flags === "r") failOnce("failFlushing", path);
      return actual.open(path, flags, mode);
    }) as typeof actual.open,
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(disk, { failReplacing: "", failFlushing: "" });
});

const agentA = useMcpProject({ name: "agent-a", version: "1.0.0" });

const connectAgentB = () => agentA.connectAgent({ name: "agent-b", version: "1.0.0" });

/** Sends a comment without attachments. */
const sendComment = (daemon: RunningDaemon, extra: Partial<FeedbackDraft> = {}) =>
  sendFeedback(daemon, { ...commentDraft, evidenceWindow: null, ...extra } as FeedbackDraft);

/** Posts a user reply; resolves with its event key. */
const followUp = async (daemon: RunningDaemon, feedbackId: string) =>
  replyEventKey((await userReply(daemon, feedbackId, "One more thing")).replies.at(-1)!.id);

/** The thread as stored, read without an agent, so that reading it records nothing. */
const stored = (feedbackId: string) => new DaemonClient({ projectRoot: agentA.root }).getFeedback(feedbackId);

const notCancelled = new AbortController().signal;

const receivedBy = (name: string) => ({ deliveredAt: expect.any(String) as string, deliveredTo: name });

describe("delivery on reads", { timeout: 30_000 }, () => {
  it("records an unfiltered listing, with and without a cursor, and leaves the events pending", async () => {
    const daemon = await agentA.startDaemon();
    const first = await sendComment(daemon);
    const client = await agentA.connectAgent();
    const { cursor } = await ok(client, "list_feedback");
    expect((await stored(first.id)).delivery).toEqual({ [feedbackEventKey(first.id)]: receivedBy("agent-a") });
    const second = await sendComment(daemon);
    const listed = await ok(client, "list_feedback", { cursor });
    expect(listed).not.toHaveProperty("deliveryNotRecorded");
    expect((await stored(second.id)).delivery).toEqual({ [feedbackEventKey(second.id)]: receivedBy("agent-a") });
    for (const { id } of [first, second]) expect(pendingEventKeys(await stored(id))).toEqual([feedbackEventKey(id)]);
  });

  it("records nothing for a filtered listing", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    await ok(await agentA.connectAgent(), "list_feedback", { status: "open" });
    expect((await stored(id)).delivery).toBeUndefined();
  });

  it("records what get_feedback and get_batch return", async () => {
    const daemon = await agentA.startDaemon();
    const alone = await sendComment(daemon);
    const key = await followUp(daemon, alone.id);
    const batched = await sendComment(daemon, { batchId: "batch-1", batchSize: 1, batchIndex: 0 });
    const client = await agentA.connectAgent();
    await ok(client, "get_feedback", { feedbackId: alone.id });
    expect((await stored(alone.id)).delivery).toEqual({
      [feedbackEventKey(alone.id)]: receivedBy("agent-a"), [key]: receivedBy("agent-a"),
    });
    expect((await stored(batched.id)).delivery).toBeUndefined();
    await ok(client, "get_batch", { batchId: "batch-1" });
    expect((await stored(batched.id)).delivery).toEqual({ [feedbackEventKey(batched.id)]: receivedBy("agent-a") });
  });

  it("records the threads a cursor listing returns, also what a filtered listing's cursor already covers", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const key = await followUp(daemon, id);
    const client = await agentA.connectAgent();
    const { cursor } = await ok(client, "list_feedback", { status: "open" });
    expect(await ok(client, "list_feedback", { cursor })).toMatchObject({ events: [], items: [{ id }] });
    expect((await stored(id)).delivery).toEqual({ [feedbackEventKey(id)]: receivedBy("agent-a"), [key]: receivedBy("agent-a") });
    await ok(client, "reply", { feedbackId: id, text: "Both done." });
    expect(pendingEventKeys(await stored(id))).toEqual([]);
  });

  it.each(["done", "resolved", "archived"] as const)("records who received an item that was %s before delivery was recorded, and keeps it handled", async (status) => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    // Without a mark, as an older agent left it.
    const { updatedAt } = await plainStatus(daemon, id, status);
    expect((await stored(id)).delivery).toBeUndefined();
    await ok(await agentA.connectAgent(), "get_feedback", { feedbackId: id });
    expect(await stored(id)).toMatchObject({ status, delivery: { [feedbackEventKey(id)]: { ...receivedBy("agent-a"), acknowledgedAt: updatedAt } } });
    expect(pendingEventKeys(await stored(id))).toEqual([]);
  });

  it("has the daemon confirm a delivery that is already stored, and keeps its time", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const client = new DaemonClient({ projectRoot: agentA.root });
    const send = vi.spyOn(client, "markDelivered");
    const marks = new DeliveryMarks(client, () => "agent-a");
    await marks.record([await stored(id)], notCancelled);
    const before = await stored(id);
    expect(before.delivery).toEqual({ [feedbackEventKey(id)]: receivedBy("agent-a") });
    expect(await marks.record([before], notCancelled)).toEqual({});
    expect(send).toHaveBeenCalledTimes(2);
    expect(await stored(id)).toEqual(before);
  });

  it("says that the tools that record delivery write", async () => {
    await agentA.startDaemon();
    const { tools } = await (await agentA.connectAgent()).listTools();
    const readOnly = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint]));
    expect(readOnly).toMatchObject({
      list_feedback: false, get_feedback: false, get_batch: false, wait_for_feedback: false, get_slot_picks: true, list_slots: true,
    });
  });

  it("records the threads a wait returns, and its own marks never end the next wait", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const client = await agentA.connectAgent();
    const { cursor } = await ok(client, "list_feedback", { status: "open" });
    const key = await followUp(daemon, id);
    const waited = await ok(client, "wait_for_feedback", { cursor, timeoutSeconds: 5 });
    expect(waited).toMatchObject({ outcome: "feedback", events: [{ kind: "user_reply" }] });
    expect((await stored(id)).delivery).toEqual({ [feedbackEventKey(id)]: receivedBy("agent-a"), [key]: receivedBy("agent-a") });
    expect(await ok(client, "wait_for_feedback", { cursor: waited.cursor, timeoutSeconds: 0 })).toMatchObject({ outcome: "timeout", events: [] });
  });

  it("keeps the first deliveredAt and names the last agent to receive a pending event", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    await ok(await agentA.connectAgent(), "get_feedback", { feedbackId: id });
    const before = (await stored(id)).delivery![feedbackEventKey(id)]!;
    await ok(await connectAgentB(), "get_feedback", { feedbackId: id });
    expect((await stored(id)).delivery![feedbackEventKey(id)]).toEqual({ ...before, deliveredTo: "agent-b" });
  });
});

describe("acknowledgement on reply and set_status", { timeout: 30_000 }, () => {
  it.each([
    ["reply", { text: "Made it bigger." }],
    ...["working", "needs-info", "done", "resolved"].map((status) => ["set_status", { status }] as const),
  ] as const)("%s %o acknowledges the thread", async (tool, args) => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const client = await agentA.connectAgent();
    const key = await followUp(daemon, id);
    await ok(client, "list_feedback");
    const { feedback } = await ok<{ feedback: Feedback }>(client, tool, { feedbackId: id, ...args });
    const after = await stored(id);
    expect(pendingEventKeys(after)).toEqual([]);
    expect(Object.keys(after.delivery!)).toEqual([feedbackEventKey(id), key]);
    expect(feedback.delivery).toEqual(after.delivery);
  });

  it("makes a done thread pending again on a new user reply, until an agent that received it answers", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const client = await agentA.connectAgent();
    const { cursor } = await ok(client, "list_feedback");
    await ok(client, "set_status", { feedbackId: id, status: "done" });
    expect(pendingEventKeys(await stored(id))).toEqual([]);
    const key = await followUp(daemon, id);
    expect(await stored(id)).toMatchObject({ status: "done" });
    expect(pendingEventKeys(await stored(id))).toEqual([key]);
    await ok(client, "list_feedback", { cursor });
    await ok(client, "reply", { feedbackId: id, text: "Done too." });
    expect(pendingEventKeys(await stored(id))).toEqual([]);
  });

  it("keeps a user reply pending that arrived after the agent's last read", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const client = await agentA.connectAgent();
    await ok(client, "get_feedback", { feedbackId: id });
    const unread = await followUp(daemon, id);
    await ok(client, "reply", { feedbackId: id, text: "Made it bigger." });
    await ok(client, "set_status", { feedbackId: id, status: "done" });
    expect(pendingEventKeys(await stored(id))).toEqual([unread]);
  });

  it("clears a thread agent A received when agent B replies, and still names A", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    await ok(await agentA.connectAgent(), "list_feedback");
    const agentB = await connectAgentB();
    await ok(agentB, "reply", { feedbackId: id, text: "On it." });
    const acknowledged = { [feedbackEventKey(id)]: { ...receivedBy("agent-a"), acknowledgedAt: expect.any(String) as string } };
    expect((await stored(id)).delivery).toEqual(acknowledged);
    // Reading it afterwards makes B its last receiver, and it stays handled.
    const before = (await stored(id)).delivery![feedbackEventKey(id)]!;
    await ok(agentB, "get_feedback", { feedbackId: id });
    expect((await stored(id)).delivery).toEqual({ [feedbackEventKey(id)]: { ...before, deliveredTo: "agent-b" } });
  });

  it.each([["reply", { text: "On it." }], ["set_status", { status: "done" }]] as const)(
    "keeps a user reply pending that only agent A received when agent B takes the thread over with %s, until B reads it", async (tool, args) => {
      const daemon = await agentA.startDaemon();
      const { id } = await sendComment(daemon);
      const client = await agentA.connectAgent();
      await ok(client, "list_feedback");
      const key = await followUp(daemon, id);
      await ok(client, "get_feedback", { feedbackId: id });
      const agentB = await connectAgentB();
      await ok(agentB, tool, { feedbackId: id, ...args });
      expect(pendingEventKeys(await stored(id))).toEqual([key]);
      await ok(agentB, "get_feedback", { feedbackId: id });
      await ok(agentB, "reply", { feedbackId: id, text: "That too." });
      expect(pendingEventKeys(await stored(id))).toEqual([]);
    });

  it("keeps a later user reply pending when an agent that took the thread over reconnects", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    await ok(await agentA.connectAgent(), "list_feedback");
    await ok(await connectAgentB(), "reply", { feedbackId: id, text: "On it." });
    const key = await followUp(daemon, id);
    await ok(await agentA.connectAgent(), "get_feedback", { feedbackId: id });
    await ok(await connectAgentB(), "set_status", { feedbackId: id, status: "done" });
    expect(pendingEventKeys(await stored(id))).toEqual([key]);
  });

  it("keeps an unread user reply pending whose id the agent has only read in another thread", async () => {
    const daemon = await agentA.startDaemon();
    const [read, other] = [await sendComment(daemon), await sendComment(daemon)];
    const key = await followUp(daemon, read.id);
    // The same reply in both threads, as after a thread's folder was copied by hand.
    const { replies } = await stored(read.id);
    const file = feedbackRecordPath(agentA.root, other.id);
    const record = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...record, replies, updatedAt: replies[0]!.createdAt }));
    const client = await agentA.connectAgent();
    await ok(client, "get_feedback", { feedbackId: read.id });
    await ok(client, "set_status", { feedbackId: other.id, status: "done" });
    expect(pendingEventKeys(await stored(other.id))).toEqual([key]);
  });

  it.each([["agent A", "agent-a"], ["nobody", null]] as const)(
    "keeps a user reply pending that only agent B received after agent C took over a thread received by %s", async (_, receiver) => {
      const daemon = await agentA.startDaemon();
      const { id } = await sendComment(daemon);
      if (receiver) await ok(await agentA.connectAgent(), "get_feedback", { feedbackId: id });
      const taker = await agentA.connectAgent({ name: "agent-c", version: "1.0.0" });
      await ok(taker, "reply", { feedbackId: id, text: "On it." });
      expect(pendingEventKeys(await stored(id))).toEqual([]);
      const key = await followUp(daemon, id);
      await ok(await connectAgentB(), "get_feedback", { feedbackId: id });
      await ok(taker, "set_status", { feedbackId: id, status: "done" });
      expect(pendingEventKeys(await stored(id))).toEqual([key]);
      await ok(taker, "get_feedback", { feedbackId: id });
      await ok(taker, "reply", { feedbackId: id, text: "That too." });
      expect(pendingEventKeys(await stored(id))).toEqual([]);
    });

  it.each([["get_feedback", {}], ["list_feedback", { status: "open" }]] as const)(
    "keeps a user reply pending that only agent B received after agent A's %s %o", async (read, args) => {
      const daemon = await agentA.startDaemon();
      const { id } = await sendComment(daemon);
      const client = await agentA.connectAgent();
      await ok(client, read, read === "get_feedback" ? { feedbackId: id } : args);
      const key = await followUp(daemon, id);
      await ok(await connectAgentB(), "get_feedback", { feedbackId: id });
      await ok(client, "reply", { feedbackId: id, text: "Made it bigger." });
      await ok(client, "set_status", { feedbackId: id, status: "done" });
      expect(pendingEventKeys(await stored(id))).toEqual([key]);
      await ok(client, "get_feedback", { feedbackId: id });
      await ok(client, "reply", { feedbackId: id, text: "That too." });
      expect(pendingEventKeys(await stored(id))).toEqual([]);
    });

  it.each(["done", "resolved"])("makes a thread set to %s without a delivery pending again when reopened", async (status) => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const client = await agentA.connectAgent();
    await ok(client, "list_feedback", { status: "open" });
    await ok(client, "set_status", { feedbackId: id, status });
    await plainStatus(daemon, id, "open");
    const reopened = await stored(id);
    const originalKey = feedbackEventKey(id);
    expect(reopened.status).toBe("open");
    expect(reopened.delivery?.[originalKey]?.acknowledgedAt).toBeUndefined();
    expect(pendingEventKeys(reopened)).toEqual([originalKey]);
    const key = await followUp(daemon, id);
    expect(pendingEventKeys(await stored(id))).toEqual([originalKey, key]);
  });

  it.each(["reply", "set_status"] as const)("keeps a user reply pending that a read returned only while the %s was under way", async (tool) => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const client = new DaemonClient({ projectRoot: agentA.root });
    const marks = new DeliveryMarks(client, () => "agent-a");
    await marks.record([await stored(id)], notCancelled);
    const key = await followUp(daemon, id);
    const change = async () => {
      const changed = await (tool === "reply" ? client.reply(id, { kind: "agent", name: "agent-a" }, "On it.") : client.setStatus(id, "done"));
      await marks.record([await stored(id)], notCancelled);
      return changed;
    };
    await marks.acknowledge(change);
    expect(pendingEventKeys(await stored(id))).toEqual([key]);
    // The next action begins after that read, so it addresses the reply.
    await marks.acknowledge(() => stored(id));
    expect(pendingEventKeys(await stored(id))).toEqual([]);
  });
});

/** A thread with an unread user reply and no delivery record, as an older daemon left it. */
const legacyThread = async (status: FeedbackStatus) => {
  const daemon = await agentA.startDaemon();
  const { id } = await sendComment(daemon);
  const key = await followUp(daemon, id);
  const file = feedbackRecordPath(agentA.root, id);
  const { delivery, ...record } = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  expect(delivery).toBeDefined();
  await writeFile(file, JSON.stringify({ ...record, status }));
  expect((await stored(id)).delivery).toBeUndefined();
  return { daemon, id, key, file };
};

/** The requests sent to the daemon from here on, as `METHOD path` and the body without its schema version. */
const watchRequests = () => {
  const requests: [string, unknown][] = [];
  const send = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
    const body = JSON.parse((init?.body as string | undefined) ?? "{}") as Record<string, unknown>;
    delete body.schemaVersion;
    requests.push([`${init?.method} ${(url as URL).pathname}`, body]);
    return send(url, init);
  });
  return requests;
};

const refusal = async (client: Awaited<ReturnType<typeof agentA.connectAgent>>, args: Record<string, unknown>) =>
  (await client.callTool({ name: "set_status", arguments: args })).structuredContent;

describe("a status change keeps the earlier delivery state", { timeout: 30_000 }, () => {
  it("asks the daemon to keep it in the status change itself, with no request before it", async () => {
    const { id } = await legacyThread("open");
    const client = await agentA.connectAgent();
    const requests = watchRequests();
    expect(await ok(client, "set_status", { feedbackId: id, status: "working", expectedStatus: "open" })).toEqual({ feedback: expect.anything() as unknown });
    await ok(client, "set_status", { feedbackId: id, status: "done" });
    const acknowledged = ["POST /delivery/acknowledged", { events: [{ feedbackId: id, key: feedbackEventKey(id) }] }];
    expect(requests).toEqual([
      [`POST /feedback/${id}/status`, { status: "working", expectedStatus: "open", keepDelivery: true }], acknowledged,
      [`POST /feedback/${id}/status`, { status: "done", keepDelivery: true }], acknowledged,
    ]);
  });

  it.each(["done", "resolved"] as const)("keeps an unread user reply pending when the thread is set to %s, also once reopened", async (status) => {
    const { daemon, id, key } = await legacyThread("open");
    const client = await agentA.connectAgent();
    const { feedback } = await ok<{ feedback: Feedback }>(client, "set_status", { feedbackId: id, status });
    expect(feedback).toMatchObject({ status });
    expect(pendingEventKeys(feedback)).toEqual([key]);
    expect(pendingEventKeys(await stored(id))).toEqual([key]);
    await ok(await connectAgentB(), "get_feedback", { feedbackId: id });
    await plainStatus(daemon, id, "open");
    expect(pendingEventKeys(await stored(id))).toEqual([feedbackEventKey(id), key]);
    await ok(client, "get_feedback", { feedbackId: id });
    await ok(client, "set_status", { feedbackId: id, status });
    expect(pendingEventKeys(await stored(id))).toEqual([]);
  });

  it.each(["done", "resolved", "archived"] as const)("keeps the replies of a thread that was %s handled when it is set to working", async (status) => {
    const { id } = await legacyThread(status);
    await ok(await agentA.connectAgent(), "set_status", { feedbackId: id, status: "working" });
    expect(await stored(id)).toMatchObject({ status: "working" });
    expect(pendingEventKeys(await stored(id))).toEqual([]);
  });

  it.each([
    ["without a delivery record", "list_feedback", { status: "open" }], ["with a delivery record", "list_feedback", {}],
  ] as const)("changes nothing on a thread %s that the user archived after the agent read it", async (_, read, args) => {
    const { daemon, id, file } = await legacyThread("open");
    const client = await agentA.connectAgent();
    await ok(client, read, args);
    await plainStatus(daemon, id, "archived");
    const before = await readFile(file, "utf8");
    const requests = watchRequests();
    expect(await refusal(client, { feedbackId: id, status: "done", expectedStatus: "open" })).toMatchObject({ error: { code: "status_changed" } });
    expect(requests.map(([request]) => request)).toEqual([`POST /feedback/${id}/status`]);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("changes nothing when the status cannot be written", async () => {
    const { id, key, file } = await legacyThread("open");
    const client = await agentA.connectAgent();
    const before = await readFile(file, "utf8");
    disk.failReplacing = file;
    expect(await refusal(client, { feedbackId: id, status: "done" })).toMatchObject({ error: { code: "internal" } });
    expect(agentA.unexpected.splice(0)).toEqual([expect.objectContaining({ code: "EIO" })]);
    expect(await readFile(file, "utf8")).toBe(before);
    expect(pendingEventKeys(await stored(id))).toContain(key);
  });

  it("keeps an unread user reply pending when the status is stored but the call fails on the last flush", async () => {
    const { daemon, id, key } = await legacyThread("open");
    const client = await agentA.connectAgent();
    disk.failFlushing = feedbackDirectoryPath(agentA.root, id);
    expect(await refusal(client, { feedbackId: id, status: "done" })).toMatchObject({ error: { code: "internal" } });
    expect(agentA.unexpected.splice(0)).toEqual([expect.objectContaining({ code: "EIO" })]);
    expect(await stored(id)).toMatchObject({ status: "done" });
    expect(pendingEventKeys(await stored(id))).toEqual([feedbackEventKey(id), key]);
    // The agent makes the failed call again: only then is the thread's own feedback acknowledged.
    await ok(client, "set_status", { feedbackId: id, status: "done" });
    expect(pendingEventKeys(await stored(id))).toEqual([key]);
    await plainStatus(daemon, id, "open");
    expect(pendingEventKeys(await stored(id))).toEqual([feedbackEventKey(id), key]);
  });

  it("keeps an unread user reply pending when the acknowledgement after the change fails, and says so", async () => {
    const { daemon, id, key } = await legacyThread("open");
    vi.spyOn(DaemonClient.prototype, "acknowledge").mockRejectedValueOnce(new Error("disk full"));
    const result = await ok(await agentA.connectAgent(), "set_status", { feedbackId: id, status: "done" });
    expect(result).toMatchObject({
      feedback: { status: "done" }, acknowledgementNotRecorded: { code: "internal", message: expect.stringContaining("disk full") as string },
    });
    expect(pendingEventKeys(await stored(id))).toEqual([feedbackEventKey(id), key]);
    await plainStatus(daemon, id, "open");
    expect(pendingEventKeys(await stored(id))).toEqual([feedbackEventKey(id), key]);
  });

  it.each([[true, false], [false, true]])("sends the change only to the daemon it was made for, when daemon.json is replaced meanwhile (keepDelivery before: %s, after: %s)", async (before, after) => {
    const { id, key } = await legacyThread("open");
    const client = new DaemonClient({ projectRoot: agentA.root });
    const info = await client.info();
    const listing = (keeps: boolean) => ({ ...info, features: DAEMON_FEATURES.filter((feature) => keeps || feature !== "keepDelivery") });
    // The daemon the change was made for has stopped: nothing listens at its address any more.
    const stopped = createServer().listen(0, "127.0.0.1");
    await once(stopped, "listening");
    const { port } = stopped.address() as AddressInfo;
    await new Promise((resolve) => stopped.close(resolve));
    vi.spyOn(client, "info").mockResolvedValue(listing(after)).mockResolvedValueOnce({ ...listing(before), port });
    await expect(client.setStatus(id, "done")).rejects.toMatchObject({ code: "daemon_unavailable" });
    vi.mocked(client.info).mockRestore();
    expect(await stored(id)).toMatchObject({ status: "open" });
    expect(pendingEventKeys(await stored(id))).toContain(key);
  });

  it.each([["without", false], ["with", true]])(
    "only changes the status of a thread %s a delivery record on a daemon without keepDelivery, and says that unread replies are not kept", async (_, recorded) => {
      const { daemon, id, key } = await legacyThread("open");
      const { daemonFile } = iterbarPaths(agentA.root);
      const info = JSON.parse(await readFile(daemonFile, "utf8")) as Record<string, unknown>;
      await writeFile(daemonFile, JSON.stringify({ ...info, features: ["expectedStatus", "controls", "announcement", "delivery"] }));
      if (recorded) await ok(await connectAgentB(), "get_feedback", { feedbackId: id });
      const { delivery } = await stored(id);
      expect(delivery === undefined).toBe(!recorded);
      const client = await agentA.connectAgent();
      const requests = watchRequests();
      const { feedback, ...rest } = await ok<{ feedback: Feedback }>(client, "set_status", { feedbackId: id, status: "done", expectedStatus: "open" });
      expect(rest).toEqual({
        unreadRepliesNotKept: { code: "unread_replies_not_kept", message: expect.stringContaining("does not keep unread user replies") as string },
      });
      expect(requests).toEqual([[`POST /feedback/${id}/status`, { status: "done", expectedStatus: "open" }]]);
      expect(feedback).toEqual(await stored(id));
      expect(feedback).toMatchObject({ status: "done" });
      expect(feedback.delivery).toEqual(delivery);
      // Reopening makes the original feedback pending. Only a recorded pending reply is carried over.
      await plainStatus(daemon, id, "open");
      expect(pendingEventKeys(await stored(id))).toEqual(recorded ? [feedbackEventKey(id), key] : [feedbackEventKey(id)]);
    });
});

describe("marks that cannot be stored", { timeout: 30_000 }, () => {
  it("still returns the feedback and posts the reply on a daemon without delivery marks, and says what was not recorded", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const { daemonFile } = iterbarPaths(agentA.root);
    const info = JSON.parse(await readFile(daemonFile, "utf8")) as Record<string, unknown>;
    await writeFile(daemonFile, JSON.stringify({ ...info, features: DAEMON_FEATURES.filter((feature) => feature !== "delivery") }));
    const client = await agentA.connectAgent();
    const outdated = expect.objectContaining({ code: "daemon_outdated" }) as unknown;
    for (const [name, args] of [["list_feedback", {}], ["get_feedback", { feedbackId: id }]] as const) {
      expect((await ok(client, name, args)).deliveryNotRecorded).toEqual(outdated);
    }
    const replied = await ok<{ feedback: Feedback; acknowledgementNotRecorded: unknown }>(client, "reply", { feedbackId: id, text: "Made it bigger." });
    expect(replied.acknowledgementNotRecorded).toEqual(outdated);
    expect(replied.feedback.replies).toHaveLength(1);
    expect((await stored(id)).delivery).toBeUndefined();
    const direct = new DaemonClient({ projectRoot: agentA.root });
    const events = [{ feedbackId: id, key: feedbackEventKey(id) }];
    await expect(direct.markDelivered(events, "agent-a")).rejects.toEqual(outdated);
    await expect(direct.acknowledge(events)).rejects.toEqual(outdated);
  });

  it("gives all requests of one acknowledgement a single time limit", async () => {
    const item = feedbackItem("feedback-a", 1_000);
    const limit = AbortSignal.abort(new Error("out of time"));
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(limit);
    const acknowledge = vi.fn((_: unknown, signal: AbortSignal) => Promise.reject(signal.reason as Error));
    const marks = new DeliveryMarks({ acknowledge } as unknown as DaemonClient, () => null);
    expect(await marks.acknowledge(() => Promise.resolve(item))).toMatchObject({
      feedback: item, acknowledgementNotRecorded: { message: expect.stringContaining("out of time") as string },
    });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(DAEMON_REQUEST_TIMEOUT_MS);
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith([{ feedbackId: item.id, key: feedbackEventKey(item.id) }], limit);
  });

  it("reports an unexpected failure with the result it belongs to", async () => {
    const fail = () => Promise.reject(new Error("disk full"));
    const client = { markDelivered: fail, acknowledge: fail } as unknown as DaemonClient;
    const item = feedbackItem("feedback-a", 1_000);
    const failure = { code: "internal", message: expect.stringContaining("disk full") as string };
    const marks = new DeliveryMarks(client, () => null);
    expect(await marks.record([item], notCancelled)).toEqual({ deliveryNotRecorded: failure });
    expect(await marks.acknowledge(() => Promise.resolve(item))).toEqual({ feedback: item, acknowledgementNotRecorded: failure });
  });

  it("records nothing for a call that was cancelled, and does not count it as read", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const key = await followUp(daemon, id);
    const marks = new DeliveryMarks(new DaemonClient({ projectRoot: agentA.root }), () => "agent-a");
    await marks.record([await stored(id)], AbortSignal.abort());
    // The reply's arrival stored what came before it: a comment nobody received.
    expect((await stored(id)).delivery).toEqual({ [feedbackEventKey(id)]: {} });
    await marks.acknowledge(() => stored(id));
    expect(pendingEventKeys(await stored(id))).toEqual([key]);
  });

  it.each([
    ["before its mark was sent", true, false], ["before its mark was sent", false, false],
    ["after its mark was stored", true, true], ["after its mark was stored", false, true],
  ])("does not count a read cancelled %s as read (thread read before: %s)", async (_, readBefore, markStored) => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const client = new DaemonClient({ projectRoot: agentA.root });
    const marks = new DeliveryMarks(client, () => "agent-a");
    if (readBefore) await marks.record([await stored(id)], notCancelled);
    const key = await followUp(daemon, id);
    const call = new AbortController();
    const markDelivered = client.markDelivered.bind(client);
    vi.spyOn(client, "markDelivered").mockImplementationOnce(async (events, agent, signal) => {
      if (!markStored) call.abort();
      const marked = await markDelivered(events, agent, signal);
      call.abort();
      return marked;
    });
    await marks.record([await stored(id)], call.signal);
    expect((await stored(id)).delivery![key]).toEqual(markStored ? receivedBy("agent-a") : undefined);
    await marks.acknowledge(() => stored(id));
    expect(pendingEventKeys(await stored(id))).toEqual([key]);
    // Nor does the mark it left let an agent on another connection, which never read the thread, address the reply.
    await ok(await connectAgentB(), "reply", { feedbackId: id, text: "On it." });
    expect(pendingEventKeys(await stored(id))).toEqual([key]);
    // Reading it for real is what lets the next action address it.
    await marks.record([await stored(id)], notCancelled);
    await marks.acknowledge(() => stored(id));
    expect(pendingEventKeys(await stored(id))).toEqual([]);
  });

  it("counts a read as read when only the time for its marks ran out", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    await followUp(daemon, id);
    const marks = new DeliveryMarks(new DaemonClient({ projectRoot: agentA.root }), () => "agent-a");
    expect(await marks.record([await stored(id)], notCancelled, AbortSignal.abort())).toHaveProperty("deliveryNotRecorded");
    await marks.acknowledge(() => stored(id));
    expect(pendingEventKeys(await stored(id))).toEqual([]);
  });
});

describe("a very large thread", { timeout: 60_000 }, () => {
  it("is marked in requests the daemon accepts", async () => {
    const daemon = await agentA.startDaemon();
    const { id } = await sendComment(daemon);
    const key = feedbackEventKey(id);
    // Events that do not exist are left out of the answer, so only the two real ones, at either end, come back.
    const missing = Array.from({ length: MAX_DELIVERY_EVENTS }, (_, index): EventRef => ({ feedbackId: id, key: replyEventKey(`missing-${index}`) }));
    const reply = await followUp(daemon, id);
    const direct = new DaemonClient({ projectRoot: agentA.root });
    const events = [{ feedbackId: id, key }, ...missing, { feedbackId: id, key: reply }];
    expect((await direct.markDelivered(events, null)).map((event) => event.key)).toEqual([key, reply]);
    expect((await direct.acknowledge(events)).map((event) => event.key)).toEqual([key, reply]);
  });
});
