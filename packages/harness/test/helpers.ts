import { processExists } from "@devroll/dev/processes";
import { afterEach } from "vitest";

import { createAgentSession, type AgentAdapter, type AgentKind, type AgentSession, type CreateAgentSessionOptions } from "../src/index.js";
import { AgentEventReader as EventReader, createFakeAgentCli, type FakeAgentCli, type FakeAgentScript } from "../src/testing.js";

export { EventReader };

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export function fakeCli(kind: AgentKind, script?: FakeAgentScript): FakeAgentCli {
  const cli = createFakeAgentCli({ kind, script });
  cleanups.push(() => cli.cleanup());
  return cli;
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
