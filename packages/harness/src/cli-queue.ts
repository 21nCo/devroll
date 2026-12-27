import { checkedLimits, type Limits } from "./cli-parser.js";
import type { CliEvent } from "./cli-records.js";
import { HarnessError } from "./errors.js";

export type Queue<T> = {
  events: AsyncIterable<T>;
  offer: (event: T) => boolean;
  end: () => void;
  stats: () => { bytes: number; count: number; overflow: boolean };
};

export function createCliQueue(limits?: Partial<Limits>): Queue<CliEvent> {
  return eventQueue(checkedLimits(limits));
}

export function eventQueue(limits: Limits, onReturn?: () => void): Queue<CliEvent> {
  const items: { json: string; size: number }[] = [];
  let bytes = 0;
  let overflow = false;
  let ended = false;
  let claimed = false;
  let returned = false;
  let pending: ((item: IteratorResult<CliEvent>) => void) | undefined;

  function end(): void {
    ended = true;
    pending?.({ done: true, value: undefined });
    pending = undefined;
  }

  function refuse(): false {
    overflow = true;
    end();
    return false;
  }

  function offer(event: CliEvent): boolean {
    if (ended) return false;
    // Keep the exact encoding charged to the queue, independent of the producer's object.
    let json: string;
    try {
      json = JSON.stringify(event);
    } catch {
      return refuse();
    }
    if (ended) return false;
    if (!json || items.length >= limits.queueEvents) return refuse();
    const size = Buffer.byteLength(json);
    if (size > limits.eventBytes || bytes + size > limits.queueBytes) return refuse();
    if (pending) {
      pending({ done: false, value: JSON.parse(json) });
      pending = undefined;
    } else {
      items.push({ json, size });
      bytes += size;
    }
    return true;
  }

  const events: AsyncIterable<CliEvent> = {
    [Symbol.asyncIterator]() {
      if (claimed) throw new HarnessError("HARNESSFN_INVALID_OPTION", "CLI events allow only one reader.");
      claimed = true;
      return {
        async next(): Promise<IteratorResult<CliEvent>> {
          if (pending) throw new HarnessError("HARNESSFN_INVALID_OPTION", "A CLI event read is already pending.");
          const item = items.shift();
          if (item) {
            bytes -= item.size;
            return { done: false, value: JSON.parse(item.json) };
          }
          if (ended) return { done: true, value: undefined };
          return new Promise<IteratorResult<CliEvent>>((resolve) => { pending = resolve; });
        },
        async return(): Promise<IteratorResult<CliEvent>> {
          if (!returned) {
            returned = true;
            items.length = 0;
            bytes = 0;
            end();
            onReturn?.();
          }
          return { done: true, value: undefined };
        },
      };
    },
  };
  return { events, offer, end, stats: () => ({ bytes, count: items.length, overflow }) };
}
