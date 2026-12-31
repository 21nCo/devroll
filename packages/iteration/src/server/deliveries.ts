import type { Message, Thread } from "../protocol.js";
import { unreadMessages } from "../unread.js";
import type { ThreadStore } from "./store.js";

export interface DeliveryFilter {
  /** Who waits: threads this agent claimed are its own, threads another one claimed are not. */
  readonly agent: string;
  readonly threadId?: string;
  /** Only threads updated after this time (ISO 8601). */
  readonly after?: string;
}

export interface TakenThread {
  readonly thread: Thread;
  readonly messageIds: string[];
}

export interface Deliveries {
  /**
   * Sets every waiting message the filter allows aside for one delivery. Nothing is written: a message counts as
   * read once the agent confirmed that it has it (`confirm`), and waits again when it does not in time (`release`).
   */
  take(deliveryId: string, filter: DeliveryFilter): Promise<TakenThread[]>;
  /** Gives back what a delivery set aside and nobody confirmed. */
  release(deliveryId: string): void;
  /**
   * Marks messages as read by the agent this delivery reached, and answers which of them it has now. Safe to repeat:
   * the message keeps the delivery's id, also over a restart. A message that went to another delivery is left out.
   */
  confirm(threadId: string, read: { readonly agent: string; readonly deliveryId: string; readonly messageIds: readonly string[] }): Promise<{ thread: Thread; messageIds: string[]; changed: boolean }>;
  close(): void;
}

export interface DeliveriesOptions {
  readonly store: ThreadStore;
  /** Whether the built-in agent works on the thread now: its messages wait until it is done. */
  readonly isRunning: (threadId: string) => boolean;
  /** Whether agents from outside may have this thread's messages, as the project's settings are now. */
  readonly mayLeave: () => Promise<(thread: Thread) => boolean>;
  /** Who holds the thread now, if anyone. */
  readonly claimedBy: (thread: Thread) => string | null;
  readonly now: () => Date;
  /** How long an agent has to confirm. */
  readonly confirmMs: number;
  /** Called when messages wait again. */
  readonly onReleased: () => void;
  readonly onError: (error: unknown) => void;
}

/** Hands each message that waits for an agent from outside to one agent, once. */
export function createDeliveries(options: DeliveriesOptions): Deliveries {
  const { store } = options;
  /** By `<threadId>/<messageId>`: the delivery a message is set aside for. Changed only under the thread's lock, or to give back. */
  const aside = new Map<string, string>();
  const timers = new Map<string, NodeJS.Timeout>();
  const key = (threadId: string, messageId: string) => `${threadId}/${messageId}`;

  const free = (thread: Thread, agent: string): boolean => {
    const holder = options.claimedBy(thread);
    return !options.isRunning(thread.id) && (holder === null || holder === agent);
  };
  const waiting = (thread: Thread, filter: DeliveryFilter, mayLeave: (thread: Thread) => boolean): Message[] => (free(thread, filter.agent)
    && mayLeave(thread)
    && (filter.threadId === undefined || filter.threadId === thread.id)
    && (filter.after === undefined || Date.parse(thread.updatedAt) > Date.parse(filter.after))
    ? unreadMessages(thread).filter(({ id }) => !aside.has(key(thread.id, id)))
    : []);

  function release(deliveryId: string): void {
    clearTimeout(timers.get(deliveryId));
    timers.delete(deliveryId);
    let released = false;
    for (const [message, holder] of aside) {
      if (holder === deliveryId) released = aside.delete(message);
    }
    if (released) options.onReleased();
  }

  return {
    release,

    async take(deliveryId, filter) {
      const taken: TakenThread[] = [];
      const mayLeave = await options.mayLeave();
      // The thread that has waited longest goes first.
      const candidates = (await store.list()).threads.filter((thread) => waiting(thread, filter, mayLeave).length > 0).reverse();
      for (const { id } of candidates) {
        try {
          await store.update(id, (current) => {
            const messageIds = waiting(current, filter, mayLeave).map((message) => message.id);
            for (const messageId of messageIds) aside.set(key(id, messageId), deliveryId);
            if (messageIds.length > 0) taken.push({ thread: current, messageIds });
            return current;
          });
        } catch (error) {
          // Deleted since the list was read, or no longer readable: the others still go out.
          options.onError(error);
        }
      }
      if (taken.length > 0) {
        const timer = setTimeout(() => release(deliveryId), options.confirmMs);
        timer.unref();
        timers.set(deliveryId, timer);
      }
      return taken;
    },

    async confirm(threadId, { agent, deliveryId, messageIds }) {
      const asked = new Set(messageIds);
      const mayLeave = await options.mayLeave();
      let has: string[] = [];
      let changed = false;
      const thread = await store.update(threadId, (current) => {
        const mayRead = free(current, agent);
        // Moved to the built-in agent since it was handed out: that agent has the messages now.
        const leaves = mayLeave(current);
        const readAt = options.now().toISOString();
        has = [];
        const messages = current.messages.map((message) => {
          if (!asked.has(message.id) || message.author.kind !== "user") return message;
          if (message.readAt) {
            if (message.deliveryId === deliveryId) has.push(message.id);
            return message;
          }
          if (!leaves) return message;
          const holder = aside.get(key(current.id, message.id));
          // Set aside for this delivery, or for none: then the agent has read the thread by itself, or this
          // confirmation comes late, or from before a restart.
          if (holder === undefined ? !mayRead : holder !== deliveryId) return message;
          has.push(message.id);
          changed = true;
          return { ...message, readAt, readBy: agent, deliveryId };
        });
        // Not a change of the conversation, so the thread keeps its place among the others.
        return changed ? { ...current, messages } : current;
      });
      for (const messageId of has) aside.delete(key(threadId, messageId));
      return { thread, messageIds: has, changed };
    },

    close() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      aside.clear();
    },
  };
}
