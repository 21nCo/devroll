import { readFile, writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DAEMON_FEATURES, feedbackEventKey, replyEventKey, type Feedback } from "@iterbar/core";
import { iterbarPaths } from "@iterbar/core/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunningDaemon } from "../daemon/index.js";
import { chooseVariantDraft, commentDraft } from "../store/test-support/helpers.js";
import { MAX_CURSOR_SEEN } from "./cursor.js";
import { DaemonClient } from "./daemon-client.js";
import { createIterbarMcpServer } from "./server.js";
import { useMcpProject } from "./test-support/agent.js";
import { ok, plainStatus, sendFeedback, userReply } from "./test-support/calls.js";
import { feedbackItem } from "./test-support/feedback.js";
import { HANDLED_EVENT_RULE, SESSION_RULE } from "./tools.js";

const project = useMcpProject({ name: "test-agent", version: "1.0.0" });
const comment = (daemon: RunningDaemon) => sendFeedback(daemon, { ...commentDraft, evidenceWindow: null });

afterEach(() => { vi.restoreAllMocks(); });

type UnacknowledgedList = { items: (Feedback & { pendingKeys: string[] })[] };

describe("unacknowledged feedback", { timeout: 30_000 }, () => {
  it("counts a delivered thread after the cursor moved past it and clears it for every agent", async () => {
    const daemon = await project.startDaemon();
    const feedback = await comment(daemon);
    const key = feedbackEventKey(feedback.id);
    const agent = await project.connectAgent();
    const other = await project.connectAgent({ name: "other-test-agent", version: "1.0.0" });

    const first = await ok<{ cursor: string; items: Feedback[]; unacknowledged: number }>(agent, "list_feedback");
    expect(first.items.map(({ id }) => id)).toEqual([feedback.id]);
    expect(first.unacknowledged).toBe(1);
    expect(await ok(agent, "list_feedback", { cursor: first.cursor })).toMatchObject({ events: [], unacknowledged: 1 });
    expect(await ok(agent, "list_feedback", { status: "done", cursor: first.cursor })).toEqual({ items: [], cursor: first.cursor });
    expect(await ok(agent, "wait_for_feedback", { cursor: first.cursor, timeoutSeconds: 0 }))
      .toMatchObject({ outcome: "timeout", items: [], events: [], unacknowledged: 1 });

    const pending = await ok<UnacknowledgedList>(other, "list_unacknowledged_feedback");
    expect(pending.items.map(({ id, pendingKeys }) => ({ id, pendingKeys }))).toEqual([{ id: feedback.id, pendingKeys: [key] }]);
    const delivery = pending.items[0]!.delivery?.[key];
    expect(delivery).toEqual({ deliveredAt: expect.any(String) as string, deliveredTo: "test-agent" });

    const acknowledged = await ok(other, "acknowledge_feedback", { feedbackId: feedback.id });
    expect(acknowledged).toEqual({
      events: [{ feedbackId: feedback.id, key, delivery: { ...delivery, acknowledgedAt: expect.any(String) as string } }],
    });
    expect(await ok(other, "acknowledge_feedback", { feedbackId: feedback.id })).toEqual(acknowledged);
    expect(await ok(agent, "list_unacknowledged_feedback")).toEqual({ items: [] });
    expect(await ok(agent, "list_feedback", { cursor: first.cursor })).toMatchObject({
      items: [{ id: feedback.id, status: "open", replies: [] }], events: [], unacknowledged: 0,
    });
  });

  it("counts individual event keys on both new and older threads when a wait returns only the new thread", async () => {
    const daemon = await project.startDaemon();
    const early = await comment(daemon);
    const withReply = await userReply(daemon, early.id, "One more detail");
    const agent = await project.connectAgent();
    const before = await ok<{ cursor: string; unacknowledged: number }>(agent, "list_feedback");
    expect(before.unacknowledged).toBe(2);
    const late = await comment(daemon);

    expect(await ok(agent, "wait_for_feedback", { cursor: before.cursor, timeoutSeconds: 1 }))
      .toMatchObject({ outcome: "feedback", items: [{ id: late.id }], unacknowledged: 3 });
    const pending = await ok<UnacknowledgedList>(agent, "list_unacknowledged_feedback");
    expect(pending.items.map(({ id, pendingKeys }) => ({ id, pendingKeys }))).toEqual([
      { id: early.id, pendingKeys: [feedbackEventKey(early.id), replyEventKey(withReply.replies[0]!.id)] },
      { id: late.id, pendingKeys: [feedbackEventKey(late.id)] },
    ]);
  });

  it("acknowledges replies this agent saw and leaves a newer reply on a done thread pending", async () => {
    const daemon = await project.startDaemon();
    const feedback = await comment(daemon);
    await plainStatus(daemon, feedback.id, "done");
    const agent = await project.connectAgent();
    expect(await ok(agent, "list_unacknowledged_feedback")).toEqual({ items: [] });

    const first = await userReply(daemon, feedback.id, "Could you check this as well?");
    const firstKey = replyEventKey(first.replies[0]!.id);
    expect(await ok(agent, "list_unacknowledged_feedback"))
      .toMatchObject({ items: [{ id: feedback.id, status: "done", pendingKeys: [firstKey] }] });

    const later = await userReply(daemon, feedback.id, "And one more thing");
    const laterKey = replyEventKey(later.replies[1]!.id);
    await ok(await project.connectAgent(), "get_feedback", { feedbackId: feedback.id, includeAttachments: false });
    await ok(agent, "acknowledge_feedback", { feedbackId: feedback.id });
    expect(await ok(agent, "list_unacknowledged_feedback"))
      .toMatchObject({ items: [{ id: feedback.id, status: "done", pendingKeys: [laterKey] }] });
    await ok(agent, "acknowledge_feedback", { feedbackId: feedback.id });
    expect(await ok(agent, "list_unacknowledged_feedback")).toEqual({ items: [] });
  });

  it("returns a reopened comment to the backlog while keeping its handled reply acknowledged", async () => {
    const daemon = await project.startDaemon();
    const feedback = await comment(daemon);
    const replied = await userReply(daemon, feedback.id, "Here is the extra context.");
    const agent = await project.connectAgent();
    await ok(agent, "list_feedback");
    await ok(agent, "set_status", { feedbackId: feedback.id, status: "done" });
    const key = feedbackEventKey(feedback.id);
    const replyKey = replyEventKey(replied.replies[0]!.id);
    const before = await new DaemonClient({ projectRoot: project.root }).getFeedback(feedback.id);
    expect(before.delivery?.[key]?.deliveredAt).toEqual(expect.any(String));
    expect(before.delivery?.[replyKey]?.acknowledgedAt).toEqual(expect.any(String));
    expect(await ok(agent, "list_unacknowledged_feedback")).toEqual({ items: [] });

    await plainStatus(daemon, feedback.id, "open");
    const nextAgent = await project.connectAgent({ name: "other-test-agent", version: "1.0.0" });
    const { items } = await ok<UnacknowledgedList>(nextAgent, "list_unacknowledged_feedback");
    expect(items.map(({ id, status, pendingKeys }) => ({ id, status, pendingKeys })))
      .toEqual([{ id: feedback.id, status: "open", pendingKeys: [key] }]);
    expect(items[0]?.delivery?.[replyKey]).toEqual(before.delivery?.[replyKey]);
    expect(items[0]?.delivery?.[key]?.deliveredAt).toBe(before.delivery?.[key]?.deliveredAt);
    expect(await ok(nextAgent, "list_feedback")).toMatchObject({ unacknowledged: 1 });
  });

  it.each(["set_status", "acknowledge_feedback", "reply"] as const)("leaves a thread pending that the user reopens before the %s acknowledgement is stored", async (tool) => {
    const daemon = await project.startDaemon();
    const { id } = await comment(daemon);
    const agent = await project.connectAgent();
    await ok(agent, "list_feedback");
    if (tool !== "set_status") await ok(agent, "set_status", { feedbackId: id, status: "done" });
    const acknowledge = DaemonClient.prototype.acknowledge;
    vi.spyOn(DaemonClient.prototype, "acknowledge").mockImplementationOnce(async function (this: DaemonClient, ...args) {
      await plainStatus(daemon, id, "open");
      return acknowledge.apply(this, args);
    });
    if (tool === "acknowledge_feedback") {
      expect(await agent.callTool({ name: tool, arguments: { feedbackId: id } }))
        .toMatchObject({ isError: true, structuredContent: { error: { code: "status_changed" } } });
    } else {
      await ok(agent, tool, { feedbackId: id, ...(tool === "reply" ? { text: "Applied." } : { status: "done" }) });
    }
    const { items } = await ok<UnacknowledgedList>(agent, "list_unacknowledged_feedback");
    expect(items).toMatchObject([{ id, status: "open", pendingKeys: [feedbackEventKey(id)] }]);

    // The agent has now seen it open, so its next acknowledgement counts.
    await ok(agent, "acknowledge_feedback", { feedbackId: id });
    expect(await ok(agent, "list_unacknowledged_feedback")).toEqual({ items: [] });
  });

  it.each(["set_status", "reply"] as const)("leaves a thread this connection never read pending when the user reopens it before the %s acknowledgement is stored", async (tool) => {
    const daemon = await project.startDaemon();
    const { id } = await comment(daemon);
    const agent = await project.connectAgent();
    if (tool === "reply") await ok(agent, "set_status", { feedbackId: id, status: "done" });
    const acknowledge = DaemonClient.prototype.acknowledge;
    const spy = vi.spyOn(DaemonClient.prototype, "acknowledge").mockImplementationOnce(async function (this: DaemonClient, ...args) {
      await plainStatus(daemon, id, "open");
      return acknowledge.apply(this, args);
    });
    await ok(agent, tool, { feedbackId: id, ...(tool === "reply" ? { text: "Applied." } : { status: "done" }) });
    expect(spy).toHaveBeenCalledOnce();

    // Setting its status is not reading it: the connection still may not acknowledge it explicitly.
    expect(await agent.callTool({ name: "acknowledge_feedback", arguments: { feedbackId: id } }))
      .toMatchObject({ isError: true, structuredContent: { error: { code: "invalid_request" } } });
    const { items } = await ok<UnacknowledgedList>(agent, "list_unacknowledged_feedback");
    expect(items).toMatchObject([{ id, status: "open", pendingKeys: [feedbackEventKey(id)] }]);
  });

  it("tells agents that a pending original key on an open thread they handled means the user reopened it", async () => {
    const plain = (text: string) => text.replaceAll("`", "").replace(/\s+/g, " ");
    const guides = ["SKILL.md", "references/tools.md"].map((path) => readFile(new URL(`../../../skills/iterbar/${path}`, import.meta.url), "utf8"));
    const reopened = "An open thread whose original-feedback key is pending again was reopened by the user and needs handling, also when you handled that event before.";
    const exception = "The exception is a thread the user reopened: an open thread whose original-feedback key is pending again needs handling, also when you handled its created event before.";
    expect(SESSION_RULE).toContain(reopened);
    expect(HANDLED_EVENT_RULE).toContain(exception);
    for (const guide of await Promise.all(guides)) {
      expect(plain(guide)).toContain(reopened);
      expect(plain(guide)).toContain(exception);
    }
  });

  it("tells agents to take the working items of a batch they resume from get_batch", async () => {
    const plain = (text: string) => text.replaceAll("`", "").replace(/\s+/g, " ");
    const docs = (path: string) => readFile(new URL(`../../../skills/iterbar/${path}`, import.meta.url), "utf8").then(plain);
    expect(await docs("SKILL.md")).toContain("from the get_batch result, the working items you are resuming");
    expect(await docs("references/tools.md")).toContain("the unfinished working items you are resuming, taken from this result");
    await project.startDaemon();
    const { tools } = await (await project.connectAgent()).listTools();
    expect(tools.find(({ name }) => name === "get_batch")?.description)
      .toContain("add the unfinished working items you are resuming from this result");
  });

  it("tells agents that an acknowledgement settles no winner pick and selects no superseding copy", async () => {
    const plain = (text: string) => text.replaceAll("`", "").replace(/\s+/g, " ");
    const docs = (path: string) => readFile(new URL(`../../../skills/iterbar/${path}`, import.meta.url), "utf8").then(plain);
    const picks = "An acknowledgement never settles a winner pick: get_slot_picks decides what the pick still needs, also when the pending list omits it.";
    const [guide, reference] = [await docs("SKILL.md"), await docs("references/tools.md")];
    for (const text of [SESSION_RULE, guide, reference]) expect(text).toContain(picks);
    expect(guide).toContain("Except on a winner pick, an acknowledged event needs no more work");
    expect(guide).toContain("act on the copy it names if it also needs action");
    expect(reference).toContain("act on the copy it names only if that copy also needs action");
  });

  it("refuses to acknowledge a thread this connection has not read, or one that is gone", async () => {
    const daemon = await project.startDaemon();
    const { id } = await comment(daemon);
    const agent = await project.connectAgent();
    const refused = async (feedbackId: string, code: string) => expect(await agent.callTool({ name: "acknowledge_feedback", arguments: { feedbackId } }))
      .toMatchObject({ isError: true, structuredContent: { error: { code } } });
    await refused(id, "invalid_request");
    await refused("feedback-gone", "not_found");
    expect(await ok(agent, "list_unacknowledged_feedback")).toMatchObject({ items: [{ id }] });
  });

  it("keeps an acknowledged winner pick for get_slot_picks to decide", async () => {
    const daemon = await project.startDaemon();
    const draft = chooseVariantDraft;
    if (draft.kind !== "choose_variant") throw new Error("Expected a winner-pick draft");
    const pick = await sendFeedback(daemon, draft);
    await userReply(daemon, pick.id, "Please use this one on mobile too.");
    const agent = await project.connectAgent();
    const picks = () => ok(agent, "get_slot_picks", { slot: draft.choice.slot, pageUrls: [pick.pageUrl] });
    const before = await picks();
    expect(before).toMatchObject({ action: "review", next: { feedbackId: pick.id, state: "eligible", userReplyPending: true } });
    await ok(agent, "list_unacknowledged_feedback");
    await ok(agent, "acknowledge_feedback", { feedbackId: pick.id });
    expect(await ok(agent, "list_unacknowledged_feedback")).toEqual({ items: [] });
    expect(await picks()).toEqual(before);
  });

  it.each([
    // Built from main before this feature: it stores acknowledgements, but reopening keeps them.
    { version: "pre-release", features: DAEMON_FEATURES.filter((feature) => feature !== "reopenPending") },
    { version: "0.7.0", features: ["expectedStatus", "controls", "announcement", "delivery"] },
  ])("refuses both tools on a $version daemon and leaves the thread as it was", async ({ features }) => {
    const daemon = await project.startDaemon();
    const feedback = await comment(daemon);
    const agent = await project.connectAgent();
    const { daemonFile } = iterbarPaths(project.root);
    const info = JSON.parse(await readFile(daemonFile, "utf8")) as Record<string, unknown>;
    await writeFile(daemonFile, JSON.stringify({ ...info, features }));
    const stored = new DaemonClient({ projectRoot: project.root });
    const before = await stored.getFeedback(feedback.id);

    for (const [name, args] of [
      ["list_unacknowledged_feedback", {}],
      ["acknowledge_feedback", { feedbackId: feedback.id }],
    ] as const) {
      const result = await agent.callTool({ name, arguments: args });
      expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: "daemon_outdated" } } });
    }
    expect(await stored.getFeedback(feedback.id)).toEqual(before);
  });

  it.each(["list_unacknowledged_feedback", "acknowledge_feedback"] as const)("cancels %s while its read is in flight", async (name) => {
    const daemon = await project.startDaemon();
    const feedback = await comment(daemon);
    const agent = await project.connectAgent();
    let daemonSignal: AbortSignal | undefined;
    const stall = (signal?: AbortSignal): Promise<never> => {
      if (!signal) throw new Error("The read did not receive a cancellation signal");
      daemonSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      });
    };
    const read = name === "list_unacknowledged_feedback"
      ? vi.spyOn(DaemonClient.prototype, "listFeedback").mockImplementation((_query, signal) => stall(signal))
      : vi.spyOn(DaemonClient.prototype, "getFeedback").mockImplementation((_id, options) => stall(options?.signal));
    try {
      const controller = new AbortController();
      const call = agent.callTool({
        name,
        arguments: name === "acknowledge_feedback" ? { feedbackId: feedback.id } : {},
      }, undefined, { signal: controller.signal });
      const rejected = expect(call).rejects.toThrow();
      await expect.poll(() => daemonSignal).toBeDefined();
      controller.abort();
      await rejected;
      await expect.poll(() => daemonSignal?.aborted).toBe(true);
    } finally {
      read.mockRestore();
    }
  });

  it.each(["feedback", "timeout"] as const)("counts the entire project after a filtered %s wait", async (outcome) => {
    const daemon = await project.startDaemon();
    await comment(daemon);
    const agent = await project.connectAgent();
    const { cursor } = await ok<{ cursor: string }>(agent, "list_feedback");
    const later = outcome === "feedback" ? await comment(daemon) : undefined;
    const listings = vi.spyOn(DaemonClient.prototype, "listFeedback");
    try {
      const result = await ok(agent, "wait_for_feedback", { cursor, timeoutSeconds: 0 });
      expect(result).toMatchObject({
        outcome,
        items: later ? [{ id: later.id }] : [],
        events: later ? [{ feedbackId: later.id, kind: "created" }] : [],
        cursor: expect.any(String) as string,
        unacknowledged: later ? 2 : 1,
      });
      expect(listings).toHaveBeenCalledTimes(2);
      expect(listings.mock.calls[0]?.[0]).toEqual({ since: expect.any(String) as string });
      expect(listings.mock.calls[1]?.[0]).toEqual({});
    } finally {
      listings.mockRestore();
    }
  });

  it.each(["list_feedback", "wait_for_feedback"] as const)("%s leaves a thread deleted while a burst was listed out of the count", async (tool) => {
    await project.startDaemon();
    const agent = await project.connectAgent();
    const base = Date.now() - 600_000;
    const replies = MAX_CURSOR_SEEN + 1;
    const deleted = feedbackItem("feedback-deleted", base);
    const kept = feedbackItem("feedback-kept", base + 1, Array.from({ length: replies }, (_, index) =>
      [`reply-${String(index).padStart(5, "0")}`, "user", base + 1_000 + index] as const));
    vi.spyOn(DaemonClient.prototype, "markDelivered").mockResolvedValue([]);
    vi.spyOn(DaemonClient.prototype, "listFeedbackAndRuns").mockResolvedValue({ items: [deleted], controlRuns: [] });
    const listings = vi.spyOn(DaemonClient.prototype, "listFeedback").mockResolvedValue([kept]);
    if (tool === "wait_for_feedback") listings.mockResolvedValueOnce([deleted]);
    listings.mockResolvedValueOnce([deleted, kept]);

    const result = await ok(agent, tool, tool === "wait_for_feedback" ? { timeoutSeconds: 1 } : {});
    expect(result).toMatchObject({ unacknowledged: replies + 1 });
    expect(listings.mock.calls.some(([query]) => query?.since !== undefined)).toBe(true);
  });

  it.each([true, false])("list_feedback keeps a burst and its cursor when only the count fails (cursor passed: %s)", async (resumed) => {
    await project.startDaemon();
    const agent = await project.connectAgent();
    const base = Date.now() - 600_000;
    const older = feedbackItem("feedback-older", base);
    const burst = feedbackItem("feedback-burst", base + 1, Array.from({ length: MAX_CURSOR_SEEN + 1 }, (_, index) =>
      [`reply-${String(index).padStart(5, "0")}`, "user", base + 1_000 + index] as const));
    vi.spyOn(DaemonClient.prototype, "markDelivered").mockResolvedValue([]);
    const first = vi.spyOn(DaemonClient.prototype, "listFeedbackAndRuns").mockResolvedValue({ items: [older], controlRuns: [] });
    const listings = vi.spyOn(DaemonClient.prototype, "listFeedback").mockResolvedValue([older]);
    const { cursor } = await ok<{ cursor: string }>(agent, "list_feedback");
    if (resumed) first.mockResolvedValue({ items: [older, burst], controlRuns: [] });
    let relisted = false;
    let countFailed = false;
    listings.mockImplementation((query) => {
      if (query?.since !== undefined) relisted = true;
      else if (relisted) {
        countFailed = true;
        return Promise.reject(new Error("The count listing failed"));
      }
      return Promise.resolve([older, burst]);
    });

    const result = await ok<{ cursor: string }>(agent, "list_feedback", resumed ? { cursor } : {});
    expect(countFailed).toBe(true);
    expect(result).toMatchObject({
      items: [{ id: older.id }, { id: burst.id }], cursor: expect.any(String) as string, unacknowledged: null,
      unacknowledgedUnavailable: expect.stringContaining("list_unacknowledged_feedback") as string,
    });
    expect(result.cursor).not.toBe(cursor);
  });

  it("returns new feedback and advances the cursor when only the full listing stalls", async () => {
    const daemon = await project.startDaemon();
    await comment(daemon);
    const agent = await project.connectAgent();
    const { cursor } = await ok<{ cursor: string }>(agent, "list_feedback");
    const feedback = await comment(daemon);
    const listFeedback = DaemonClient.prototype.listFeedback;
    const listings = vi.spyOn(DaemonClient.prototype, "listFeedback").mockImplementation(function (this: DaemonClient, query, signal) {
      return query?.since ? listFeedback.call(this, query, signal) : stallUntilAborted(signal);
    });
    let nextCursor: string;
    try {
      const result = await ok<{ cursor: string }>(agent, "wait_for_feedback", { cursor, timeoutSeconds: 0 });
      expect(result).toMatchObject({
        outcome: "feedback", items: [{ id: feedback.id }], events: [{ feedbackId: feedback.id, kind: "created" }],
        unacknowledged: null,
        unacknowledgedUnavailable: expect.stringContaining("list_unacknowledged_feedback") as string,
      });
      expect(result.cursor).not.toBe(cursor);
      nextCursor = result.cursor;
    } finally {
      listings.mockRestore();
    }
    expect(await ok(agent, "wait_for_feedback", { cursor: nextCursor, timeoutSeconds: 0 })).toMatchObject({
      outcome: "timeout", items: [], events: [], unacknowledged: 2,
    });
  });

  it("leaves a user reply pending when its wait is cancelled after delivery is recorded", async () => {
    const daemon = await project.startDaemon();
    const feedback = await comment(daemon);
    const agent = await project.connectAgent();
    const first = await ok<{ cursor: string }>(agent, "list_feedback");
    const thread = await userReply(daemon, feedback.id, "This reply still needs an answer");
    const key = replyEventKey(thread.replies[0]!.id);
    const markDelivered = DaemonClient.prototype.markDelivered;
    const marks = vi.spyOn(DaemonClient.prototype, "markDelivered").mockImplementation(async function (this: DaemonClient, events, to, signal) {
      await markDelivered.call(this, events, to, signal);
      return stallUntilAborted(signal);
    });
    const controller = new AbortController();
    try {
      const waiting = agent.callTool({ name: "wait_for_feedback", arguments: { cursor: first.cursor, timeoutSeconds: 0 } }, undefined, {
        signal: controller.signal,
      });
      const rejected = expect(waiting).rejects.toThrow();
      const stored = new DaemonClient({ projectRoot: project.root });
      await expect.poll(async () => (await stored.getFeedback(feedback.id)).delivery?.[key]?.deliveredTo).toBe("test-agent");
      controller.abort();
      await rejected;
    } finally {
      controller.abort();
      marks.mockRestore();
    }
    await ok(agent, "acknowledge_feedback", { feedbackId: feedback.id });
    expect(await ok(agent, "list_unacknowledged_feedback"))
      .toMatchObject({ items: [{ id: feedback.id, pendingKeys: [key] }] });
  });

  it("sends progress while reading the separate project-wide count", async () => {
    const daemon = await project.startDaemon();
    await comment(daemon);
    const mcp = createIterbarMcpServer({ projectRoot: project.root, heartbeatMs: 25, onError: (error) => project.unexpected.push(error) });
    project.onClose(() => mcp.close());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcp.server.connect(serverTransport);
    const agent = new Client({ name: "test-progress-agent", version: "1.0.0" });
    project.onClose(() => agent.close());
    await agent.connect(clientTransport);
    const { cursor } = await ok<{ cursor: string }>(agent, "list_feedback");

    const listFeedback = DaemonClient.prototype.listFeedback;
    let allowCount: (() => void) | undefined;
    const listings = vi.spyOn(DaemonClient.prototype, "listFeedback").mockImplementation(async function (this: DaemonClient, query, signal) {
      if (!query?.since) {
        await new Promise<void>((resolve) => { allowCount = resolve; });
      }
      return listFeedback.call(this, query, signal);
    });
    try {
      const result = await agent.callTool({ name: "wait_for_feedback", arguments: { cursor, timeoutSeconds: 0 } }, undefined, {
        timeout: 2_000,
        resetTimeoutOnProgress: true,
        onprogress: () => allowCount?.(),
      });
      expect(result.structuredContent).toMatchObject({ outcome: "timeout", items: [], events: [], unacknowledged: 1 });
    } finally {
      allowCount?.();
      listings.mockRestore();
    }
  });
});

function stallUntilAborted(signal?: AbortSignal): Promise<never> {
  if (!signal) throw new Error("The backlog read did not receive a cancellation signal");
  signal.throwIfAborted();
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
  });
}
