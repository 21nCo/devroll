import type { Thread } from "@devroll/iteration";
import { describe, expect, it } from "vitest";
import { toolError } from "@devroll/tools";
import type { HandedOver, ThreadsDaemonClient } from "./daemon-client.js";
import { waitForThread } from "./thread-tools.js";

const NOW = "2026-01-01T00:00:00.000Z";
const thread: Thread = {
  schemaVersion: 1, id: "thread-1", kind: "chat", title: "", status: "open", anchor: null, choice: null, agent: null, claim: null, lastTurnId: null, createdAt: NOW, updatedAt: NOW,
  messages: [{ id: "message-1", author: { kind: "user", name: null }, text: "Look", createdAt: NOW, context: null, attachments: [], turnId: null, readAt: null }],
};

/** A daemon that hands one message over and remembers the delivery it was confirmed in, as the real one does. */
function fakeClient(confirming: (attempt: number) => void = () => undefined) {
  const state = { readIn: null as string | null, waits: 0, confirms: 0 };
  const client = {
    waitForMessages: async (): Promise<HandedOver> => {
      state.waits += 1;
      return state.readIn === null
        ? { deliveryId: `delivery-${state.waits}`, deliveries: [{ thread, messageIds: ["message-1"] }] }
        : { deliveryId: null, deliveries: [] };
    },
    confirmRead: async (_threadId: string, { deliveryId }: { deliveryId: string }) => {
      state.confirms += 1;
      state.readIn ??= deliveryId;
      const messageIds = state.readIn === deliveryId ? ["message-1"] : [];
      confirming(state.confirms);
      return { thread, messageIds };
    },
  } as unknown as ThreadsDaemonClient;
  return { client, state };
}
const never = new AbortController().signal;

describe("receiving a message", () => {
  it("confirms again when the answer to the confirmation got lost, and passes the message on once", async () => {
    const { client, state } = fakeClient((attempt) => {
      if (attempt === 1) throw toolError("daemon_unavailable", "gone");
    });
    const waited = await waitForThread(client, { timeoutMs: 1000, signal: never });
    expect(waited).toMatchObject({ outcome: "threads", threads: [{ id: "thread-1" }] });
    expect(waited.newMessages).toEqual(new Map([["thread-1", ["message-1"]]]));
    expect(state.confirms).toBe(2);
    expect(await waitForThread(client, { timeoutMs: 0, signal: never })).toMatchObject({ outcome: "timeout", threads: [] });
  });

  it("brings a message back with the next wait when the daemon stayed away after it was confirmed", async () => {
    let away = true;
    const { client } = fakeClient(() => {
      if (away) throw toolError("daemon_unavailable", "gone");
    });
    const undelivered = new Set<HandedOver>();
    await expect(waitForThread(client, { timeoutMs: 1000, signal: never, undelivered })).rejects.toMatchObject({ code: "daemon_unavailable" });
    away = false;
    expect((await waitForThread(client, { timeoutMs: 0, signal: never, undelivered })).threads).toHaveLength(1);
    expect((await waitForThread(client, { timeoutMs: 0, signal: never, undelivered })).threads).toHaveLength(0);
  });

  it("brings a message back with the next wait when the call was cancelled while it was confirmed", async () => {
    const controller = new AbortController();
    const { client } = fakeClient((attempt) => {
      if (attempt === 1) controller.abort();
    });
    const undelivered = new Set<HandedOver>();
    await expect(waitForThread(client, { timeoutMs: 1000, signal: controller.signal, undelivered })).rejects.toMatchObject({ code: "cancelled" });
    expect((await waitForThread(client, { timeoutMs: 0, signal: never, undelivered })).threads).toHaveLength(1);
    expect(undelivered.size).toBe(0);
  });

  it("does not pass on what another agent got first", async () => {
    const { client, state } = fakeClient();
    state.readIn = null;
    const late = { ...client, waitForMessages: async (): Promise<HandedOver> => {
      const handed = await client.waitForMessages({ agent: "a", timeoutMs: 0 }) as HandedOver;
      state.readIn = "delivery-of-another";
      return handed;
    } };
    expect(await waitForThread(late, { timeoutMs: 0, signal: never })).toMatchObject({ outcome: "timeout", threads: [] });
  });
});
