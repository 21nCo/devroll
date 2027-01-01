import type { AgentAdapter, AgentProbe, AgentSession, CreateAgentSessionOptions } from "@devroll/harness";

/** The two functions of `@devroll/harness` the service calls. Tests give their own. */
export interface AgentHarness {
  createAgentSession(options: CreateAgentSessionOptions): AgentSession;
  probeAgent(options: { readonly adapter: AgentAdapter; readonly home?: string | null; readonly signal?: AbortSignal }): Promise<AgentProbe>;
}

let loaded: Promise<AgentHarness> | undefined;

/** Loads `@devroll/harness` when the first session or probe needs it. */
export function defaultHarness(): Promise<AgentHarness> {
  loaded ??= import("@devroll/harness").then(({ createAgentSession, probeAgent }) => ({ createAgentSession, probeAgent }));
  return loaded;
}
