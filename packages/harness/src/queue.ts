import type { AgentEvent } from "./types.js";

/**
 * Event stream for one consumer. Nothing is dropped; while the consumer is behind, consecutive text
 * deltas of one message are joined into one event, so a slow reader holds text rather than events.
 */
export class EventQueue implements AsyncIterable<AgentEvent> {
  #items: AgentEvent[] = [];
  #waiter: ((result: IteratorResult<AgentEvent>) => void) | null = null;
  #ended = false;
  #claimed = false;
  #abandoned = false;

  push(event: AgentEvent): void {
    if (this.#ended || this.#abandoned) return;
    if (this.#waiter) {
      const deliver = this.#waiter;
      this.#waiter = null;
      deliver({ value: event, done: false });
      return;
    }
    const last = this.#items[this.#items.length - 1];
    if (event.type === "message.delta" && last?.type === "message.delta" && last.turnId === event.turnId && last.messageId === event.messageId) {
      this.#items[this.#items.length - 1] = { ...last, text: last.text + event.text };
      return;
    }
    this.#items.push(event);
  }

  /** Events already queued are still delivered; the stream finishes after them. */
  end(): void {
    this.#ended = true;
    const deliver = this.#waiter;
    this.#waiter = null;
    deliver?.({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    if (this.#claimed) throw new Error("Agent session events can be read by one consumer only.");
    this.#claimed = true;
    return {
      next: async (): Promise<IteratorResult<AgentEvent>> => {
        const event = this.#items.shift();
        if (event) return { value: event, done: false };
        if (this.#ended || this.#abandoned) return { value: undefined, done: true };
        return new Promise<IteratorResult<AgentEvent>>((resolve) => { this.#waiter = resolve; });
      },
      return: async (): Promise<IteratorResult<AgentEvent>> => {
        this.#abandoned = true;
        this.#items = [];
        return { value: undefined, done: true };
      },
    };
  }
}
