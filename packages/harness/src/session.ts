import { HarnessError } from "./errors.js";
import type { AgentAdapter, AgentProbe, AgentSession, CreateAgentSessionOptions } from "./types.js";

function checkAdapter(adapter: AgentAdapter | undefined): AgentAdapter {
  if (!adapter || typeof adapter.start !== "function" || typeof adapter.probe !== "function") {
    throw new HarnessError("HARNESSFN_INVALID_OPTION", "adapter must be an agent adapter, such as claudeCode from @devroll/harness/claude-code.");
  }
  return adapter;
}

/** Starts a streaming session with a local coding-agent CLI. Throws on options that are invalid or unsafe. */
export function createAgentSession(options: CreateAgentSessionOptions): AgentSession {
  const { adapter, ...rest } = options;
  return checkAdapter(adapter).start(rest);
}

/** Reports whether the adapter's CLI is installed, recent enough and signed in. Starts no model session. */
export function probeAgent(options: { readonly adapter: AgentAdapter; readonly home?: string | null; readonly executable?: string; readonly signal?: AbortSignal }): Promise<AgentProbe> {
  const { adapter, ...rest } = options;
  return checkAdapter(adapter).probe(rest);
}
