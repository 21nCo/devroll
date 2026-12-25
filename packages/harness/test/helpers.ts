import { processExists } from "@devfn/processes";
import { afterEach } from "vitest";

import { createAgentSession, type AgentAdapter, type AgentEvent, type AgentKind, type AgentSession, type CreateAgentSessionOptions } from "../src/index.js";
import { createFakeAgentCli, type FakeAgentCli, type FakeAgentScript } from "../src/testing.js";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export function fakeCli(kind: AgentKind, script?: FakeAgentScript): FakeAgentCli {
  const cli = createFakeAgentCli({ kind, script });
  cleanups.push(() => cli.cleanup());
  return cli;
}

type EventOf<T extends AgentEvent["type"]> = Extract<AgentEvent, { type: T }>;

/** Reads a session's events one at a time and keeps everything it has seen. */
export class EventReader {
  readonly seen: AgentEvent[] = [];
  readonly #iterator: AsyncIterator<AgentEvent>;

  constructor(session: AgentSession) {
    this.#iterator = session.events[Symbol.asyncIterator]();
  }

  async until<T extends AgentEvent["type"]>(type: T): Promise<EventOf<T>> {
    for (;;) {
      const next = await this.#iterator.next();
      if (next.done) throw new Error(`Events ended before ${type}: ${this.types().join(", ")}`);
      this.seen.push(next.value);
      if (next.value.type === type) return next.value as EventOf<T>;
    }
  }

  /** Reads until the stream ends. */
  async rest(): Promise<AgentEvent[]> {
    for (;;) {
      const next = await this.#iterator.next();
      if (next.done) return this.seen;
      this.seen.push(next.value);
    }
  }

  of<T extends AgentEvent["type"]>(type: T): EventOf<T>[] {
    return this.seen.filter((event): event is EventOf<T> => event.type === type);
  }

  /** Event types in order, without text deltas: how many of those arrive depends on timing. */
  types(): string[] {
    return this.seen.map((event) => event.type).filter((type) => type !== "message.delta");
  }
}

export function startSession(adapter: AgentAdapter, cli: FakeAgentCli, options: Partial<Omit<CreateAgentSessionOptions, "adapter">> = {}): { session: AgentSession; reader: EventReader } {
  const session = createAgentSession({ adapter, cwd: cli.directory, permission: "edit", executable: cli.executable, ...options });
  cleanups.push(() => session.close());
  return { session, reader: new EventReader(session) };
}

export async function waitFor(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Waits until every process is gone. A stopped process can stay listed for a moment until it is reaped. */
export function waitGone(pids: readonly number[]): Promise<void> {
  return waitFor(() => pids.every((pid) => !processExists(pid)), `processes ${pids.join(", ")} to exit`);
}

export async function rejection(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error("Expected the promise to reject.");
}

export function thrown(action: () => unknown): { code?: string; message: string } {
  try {
    action();
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error("Expected the call to throw.");
}
