import {
  feedbackDelivery,
  feedbackEvents,
  feedbackEventKey,
  type AcknowledgeEvent,
  type EventRef,
  type Feedback,
  type FeedbackStatus,
} from "@iterbar/core";
import { DAEMON_REQUEST_TIMEOUT_MS, type ChangedFeedback, type DaemonClient, type MarkedEvents } from "./daemon-client.js";
import { daemonUnavailable, IterbarToolError } from "./errors.js";

/**
 * Reported next to the result of a call that did its work but could not store its delivery or acknowledgement marks.
 * The events stay pending, so nothing is lost: they are only listed as unhandled for longer.
 */
export interface MarkFailure {
  readonly code: string;
  readonly message: string;
}

function markFailure(error: unknown, consequence: string): MarkFailure {
  const reason = error instanceof Error ? error.message : String(error);
  return { code: error instanceof IterbarToolError ? error.code : "internal", message: `${consequence} ${reason}` };
}

/** Reported next to a status change that an older daemon made without keeping the thread's earlier delivery state. */
const UNREAD_REPLIES_NOT_KEPT: MarkFailure = {
  code: "unread_replies_not_kept",
  message: "Your change was stored, so do not repeat it. The running Iterbar daemon is older than this MCP server and does not keep "
    + "unread user replies: they may now count as handled, so read the thread for any you have not seen. The thread was not acknowledged. "
    + "Ask the user to update Iterbar in the project and restart the dev server.",
};

const toRef = ({ feedbackId, key }: EventRef): EventRef => ({ feedbackId, key });

/** Names an event across threads: a user reply's key alone only does within its own. */
const eventId = ({ feedbackId, key }: EventRef): string => `${feedbackId} ${key}`;

/**
 * A thread's creation and the replies the agent was shown before it acted. The creation names the status the agent saw,
 * so that it stays pending when the user has reopened the thread since. An agent that neither read the thread nor set its
 * status saw none.
 */
function addressedEvents(feedback: Feedback, shown: ReadonlySet<string>, seenStatus: FeedbackStatus | undefined): AcknowledgeEvent[] {
  return feedbackEvents(feedback).filter((event) => event.kind === "created" || shown.has(eventId(event)))
    .map((event) => ({ ...toRef(event), ...(event.kind === "created" && seenStatus !== undefined ? { seenStatus } : {}) }));
}

/**
 * The delivery and acknowledgement marks of one agent's MCP connection.
 *
 * It remembers which events this connection returned to the agent, because the stored marks only name the last agent to
 * receive an event: they do not tell whether this agent read a user reply before it answered the thread. Only
 * reads count: a user reply that first comes back in the result of a reply or status change stays pending until a read.
 */
export class DeliveryMarks {
  readonly #client: DaemonClient;
  /** The name delivery is recorded under; known once the MCP client has said who it is. */
  readonly #agent: () => string | null;
  /** {@link eventId} of the events this connection returned to the agent. */
  readonly #shown = new Set<string>();
  /** The status of each thread from the read or status change that finished last on this connection. */
  readonly #seenStatus = new Map<string, FeedbackStatus>();

  constructor(client: DaemonClient, agent: () => string | null) {
    this.#client = client;
    this.#agent = agent;
  }

  /** Remembers that the agent was shown every event of `items`, and their status, without recording a delivery. */
  show(items: readonly Feedback[]): void {
    for (const event of items.flatMap((item) => feedbackEvents(item))) this.#shown.add(eventId(event));
    for (const { id, status } of items) this.#seenStatus.set(id, status);
  }

  /**
   * Records that the agent received every event of `items`, handled or not. Call it once the result that holds them is
   * ready, so that a call that fails records nothing. The store keeps an event's first `deliveredAt` and its
   * acknowledgement. Events that already name this agent are sent too: the store then only confirms that an earlier
   * mark reached the disk.
   *
   * When `cancelled` aborts, the agent gets no result, so the events do not count as shown to it, even if their marks
   * were stored. When `limit` aborts, the marks are given up and the result is still returned.
   *
   * A failure never costs the agent what it read: it is returned, to be reported with the result.
   */
  async record(
    items: readonly Feedback[], cancelled: AbortSignal, limit = AbortSignal.timeout(DAEMON_REQUEST_TIMEOUT_MS),
  ): Promise<{ deliveryNotRecorded?: MarkFailure }> {
    const result = await this.recordDelivery(items, AbortSignal.any([cancelled, limit]));
    if (!cancelled.aborted) this.show(items);
    return result;
  }

  /** Records delivery on disk. When other response work is pending, call show only once the entire result is ready. */
  async recordDelivery(items: readonly Feedback[], signal: AbortSignal): Promise<{ deliveryNotRecorded?: MarkFailure }> {
    if (!items.length) return {};
    try {
      const received = items.flatMap((item) => feedbackEvents(item)).map(toRef);
      await this.#client.markDelivered(received, this.#agent(), signal);
    } catch (error) {
      return { deliveryNotRecorded: markFailure(error, "This result is complete; only the record that you received it was not stored.") };
    }
    return {};
  }

  /**
   * Acknowledges a thread the agent read, without replying or setting its status. An unseen user reply stays pending.
   * When the thread no longer has the status the agent saw, its original feedback stays pending too and the call fails.
   */
  async acknowledgeFeedback(feedbackId: string, signal: AbortSignal): Promise<MarkedEvents> {
    const shown = new Set(this.#shown);
    const seenStatus = this.#seenStatus.get(feedbackId);
    const deadline = AbortSignal.timeout(DAEMON_REQUEST_TIMEOUT_MS);
    const requests = AbortSignal.any([signal, deadline]);
    try {
      const read = () => this.#client.getFeedback(feedbackId, { signal: requests, requires: "reopenPending" });
      const feedback = await read();
      // A status this connection set without reading the thread does not count as having read it.
      if (seenStatus === undefined || !shown.has(eventId({ feedbackId, key: feedbackEventKey(feedbackId) }))) {
        throw new IterbarToolError("invalid_request", `Read feedback ${feedbackId} with get_feedback before you acknowledge it; nothing was acknowledged`);
      }
      const acknowledged = await this.#client.acknowledge(addressedEvents(feedback, shown, seenStatus), requests, "reopenPending");
      if (acknowledged.some(({ key }) => key === feedbackEventKey(feedbackId))) return acknowledged;
      // Left out because the thread is gone, which this read reports, or because its status changed.
      const { status } = await read();
      throw new IterbarToolError("status_changed", `Feedback ${feedbackId} was ${seenStatus} when you read it and is now ${status}, so its original feedback stays pending. Read it again and handle it from what it says now`);
    } catch (error) {
      if (!signal.aborted && deadline.aborted && !(error instanceof IterbarToolError)) {
        throw daemonUnavailable("The Iterbar daemon did not confirm the acknowledgement in time.", { cause: error });
      }
      throw error;
    }
  }

  /**
   * Runs `change`, the agent's reply or status change, acknowledges the events it addresses, and returns the thread
   * with those marks. `change` resolves with the thread as the daemon stored it.
   *
   * The action addresses the thread's own feedback, whoever received it, and the user replies this connection had
   * returned to the agent when the action began: a read that finishes while `change` runs came too late for it. Any
   * other user reply stays pending until the agent reads it, also when it is marked as delivered: another agent may
   * have received it without acting on it, or the read that stored the mark was cancelled, and acknowledging it would
   * hide it from everyone.
   *
   * On a connection that has read the thread or set its status, the thread's own feedback is acknowledged only while the
   * thread has that status, or the one this action set: one that the user reopened since stays pending. A reply on any
   * other connection names no status, so its acknowledgement also counts when the user reopened the thread just before it.
   *
   * The acknowledgement is always stored: a status such as `done` only implies one while the item has no marks, and
   * reopening the thread would undo it. The exception is a status change whose daemon did not keep the thread's earlier
   * delivery state (`deliveryNotKept`): on a thread without marks, the first one stores what the new status implies for
   * every event, so `done` would acknowledge unread user replies for good. It gets no mark, and the result says so.
   *
   * When `change` fails, so does this call. Once it is stored, a failure is returned with it instead of failing the
   * call, which would make the agent post it again.
   */
  async acknowledge(
    change: () => Promise<ChangedFeedback>,
  ): Promise<{ feedback: Feedback; acknowledgementNotRecorded?: MarkFailure; unreadRepliesNotKept?: MarkFailure }> {
    const shown = new Set(this.#shown);
    const seenBefore = new Map(this.#seenStatus);
    const { deliveryNotKept, statusSet, ...feedback } = await change();
    if (statusSet) this.#seenStatus.set(feedback.id, feedback.status);
    const seenStatus = statusSet ? feedback.status : seenBefore.get(feedback.id);
    if (deliveryNotKept) return { feedback, unreadRepliesNotKept: UNREAD_REPLIES_NOT_KEPT };
    const addressed = addressedEvents(feedback, shown, seenStatus);
    const delivery = feedbackDelivery(feedback);
    try {
      // One limit for all its requests, so that a slow daemon cannot hold back the answer to a change that was stored.
      for (const marked of await this.#client.acknowledge(addressed, AbortSignal.timeout(DAEMON_REQUEST_TIMEOUT_MS))) delivery[marked.key] = marked.delivery;
      return { feedback: { ...feedback, delivery } };
    } catch (error) {
      return {
        feedback,
        acknowledgementNotRecorded: markFailure(error, "Your change was stored, so do not repeat it; only the acknowledgement of the thread was not."),
      };
    }
  }
}
