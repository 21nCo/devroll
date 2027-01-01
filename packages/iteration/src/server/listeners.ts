import type { OutsideAgent } from "../protocol.js";

export interface Listeners {
  /** The agents that wait for messages now, or did a moment ago, by name. */
  list(): OutsideAgent[];
  /** Notes a request of this agent that waits for work. Call the result once when that request is over. */
  arrive(name: string): () => void;
  close(): void;
}

/**
 * Knows which agents from outside listen, from the requests in which they wait for messages. A wait is made of many
 * short requests, so an agent counts as gone only once none has been open for `graceMs`.
 */
export function createListeners(options: { readonly graceMs: number; readonly now: () => Date; readonly onChange: (agents: OutsideAgent[]) => void }): Listeners {
  const agents = new Map<string, { open: number; lastSeenAt: string; gone?: NodeJS.Timeout }>();
  let closed = false;
  const list = () => [...agents].map(([name, { lastSeenAt }]) => ({ name, lastSeenAt })).sort((left, right) => (left.name < right.name ? -1 : 1));

  return {
    list,
    arrive(name) {
      const lastSeenAt = options.now().toISOString();
      const known = agents.get(name);
      const agent = known ?? { open: 0, lastSeenAt };
      clearTimeout(agent.gone);
      agent.open += 1;
      agent.lastSeenAt = lastSeenAt;
      agents.set(name, agent);
      if (!known) options.onChange(list());
      let left = false;
      return () => {
        if (left) return;
        left = true;
        agent.open -= 1;
        agent.lastSeenAt = options.now().toISOString();
        if (agent.open > 0 || closed) return;
        agent.gone = setTimeout(() => {
          agents.delete(name);
          options.onChange(list());
        }, options.graceMs);
        agent.gone.unref();
      };
    },
    close() {
      closed = true;
      for (const { gone } of agents.values()) clearTimeout(gone);
    },
  };
}
