import type { AgentAdapter } from "@devroll/harness";
import { z } from "zod";
import { agentDescriptionSchema, agentMarkSchema, type AgentDescription } from "../protocol.js";

/** How an agent's CLI counts what it reports when a turn ends. */
export interface UsageReporting {
  /** Whether the input figure already counts the tokens read from the cache. */
  readonly cachedInInput: boolean;
  /** Token figures are of the turn alone, or of the whole conversation so far (resumed processes included). */
  readonly tokens: "turn" | "conversation";
  /** The cost is of the turn alone, or of the CLI process so far. */
  readonly cost: "turn" | "process";
}

/** For an agent that reads MCP servers from its home: its CLI's arguments for adding and listing them. */
export interface HomeMcpCommands {
  readonly addArgs: (name: string, command: readonly string[]) => readonly string[];
  readonly listArgs: readonly string[];
  readonly lists?: ((output: string, name: string) => boolean) | undefined;
}

/** Everything the service needs to know about an agent besides how to run it. */
export interface AdapterFacts {
  /** As clients are told. */
  readonly description: AgentDescription;
  /** The executable looked up on `PATH`. */
  readonly executable: string;
  readonly usage: UsageReporting;
  /** Null for an agent that takes MCP servers per session. */
  readonly homeMcp: HomeMcpCommands | null;
}

const usageSchema = z.object({ cachedInInput: z.boolean(), tokens: z.enum(["turn", "conversation"]), cost: z.enum(["turn", "process"]) });

/** What an adapter says about itself (`description` of `@devroll/harness`), read without trusting its shape. */
const adapterDescriptionSchema = agentDescriptionSchema.omit({ kind: true, mark: true, home: true }).extend({
  home: agentDescriptionSchema.shape.home.unwrap(),
  executable: z.string().min(1).max(100),
  usage: usageSchema,
});

/**
 * Read off the CLIs' own output: Claude Code reports a turn's tokens with cached ones apart and a cost that adds up
 * while its process lives; Codex reports the conversation's running totals, cached tokens inside the input figure.
 */
export const USAGE_REPORTING: { readonly "claude-code": UsageReporting; readonly codex: UsageReporting } = {
  "claude-code": { cachedInInput: false, tokens: "turn", cost: "process" },
  codex: { cachedInInput: true, tokens: "conversation", cost: "turn" },
};

interface Fallback {
  readonly displayName: string;
  readonly variable: string;
  readonly example: string;
  readonly install: string;
  readonly signIn: string;
  readonly models: readonly string[];
  readonly usage: UsageReporting;
}

/**
 * The two built-in agents as an adapter from before descriptions existed leaves them unsaid. Used only for such an
 * adapter: one that describes itself is taken at its word.
 */
const FALLBACKS: Readonly<Record<string, Fallback>> = {
  "claude-code": {
    displayName: "Claude Code", variable: "CLAUDE_CONFIG_DIR", example: "~/.claude-work", install: "npm install -g @anthropic-ai/claude-code", signIn: "claude /login",
    models: ["opus", "sonnet", "haiku"], usage: USAGE_REPORTING["claude-code"],
  },
  codex: {
    displayName: "Codex", variable: "CODEX_HOME", example: "~/.codex-work", install: "npm install -g @openai/codex", signIn: "codex login",
    models: [], usage: USAGE_REPORTING.codex,
  },
};

const CODEX_HOME_MCP: HomeMcpCommands = {
  addArgs: (name, command) => ["mcp", "add", name, "--", ...command],
  listArgs: ["mcp", "list", "--json"],
};

/** `my-agent` as "My Agent", for an adapter that gives no name. */
function nameOf(kind: string): string {
  return kind.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

function undescribed(kind: string, adapter: AgentAdapter): AdapterFacts {
  const known = Object.hasOwn(FALLBACKS, kind) ? FALLBACKS[kind] : undefined;
  const perSession = adapter.capabilities.sessionMcpServers;
  const displayName = known?.displayName ?? nameOf(kind);
  return {
    description: {
      kind,
      displayName,
      shortName: displayName.split(" ")[0] ?? displayName,
      home: known ? { variable: known.variable, hint: `The folder ${displayName} keeps its settings and sign-in in.`, example: known.example } : null,
      commands: { install: known?.install ?? null, signIn: known?.signIn ?? null, update: null },
      models: (known?.models ?? []).map((id) => ({ id, label: id })),
      mcp: perSession ? "session" : "home",
      // A resumed Codex conversation keeps the sandbox it began with, so another preset needs a new one.
      sessionKeeps: { model: true, permission: kind !== "codex" || adapter.capabilities.presetChangeable },
      permissions: ["edit", "read-only"],
      versionFloor: adapter.versionFloor,
      mark: null,
    },
    executable: kind === "claude-code" ? "claude" : kind,
    usage: known?.usage ?? { cachedInInput: false, tokens: "turn", cost: "turn" },
    homeMcp: perSession ? null : kind === "codex" ? CODEX_HOME_MCP : null,
  };
}

function homeMcpOf(adapter: AgentAdapter): HomeMcpCommands | null {
  const given = (adapter as { readonly homeMcp?: unknown }).homeMcp as Partial<HomeMcpCommands> | null | undefined;
  if (!given || typeof given.addArgs !== "function" || !Array.isArray(given.listArgs) || given.listArgs.some((arg) => typeof arg !== "string")) return null;
  return { addArgs: given.addArgs, listArgs: given.listArgs, lists: typeof given.lists === "function" ? given.lists : undefined };
}

const known = new WeakMap<AgentAdapter, AdapterFacts>();

/**
 * What an adapter says about itself, checked; for an adapter that says nothing, what is known of the built-in agents
 * and plain defaults for any other. A mark that is not plain path data is dropped.
 */
export function describeAdapter(kind: string, adapter: AgentAdapter): AdapterFacts {
  const cached = known.get(adapter);
  if (cached && cached.description.kind === kind) return cached;
  const given = (adapter as { readonly description?: unknown }).description;
  const parsed = adapterDescriptionSchema.safeParse(given);
  let facts: AdapterFacts;
  if (!parsed.success) {
    facts = undescribed(kind, adapter);
  } else {
    const { executable, usage, ...shown } = parsed.data;
    const mark = agentMarkSchema.safeParse((given as { readonly mark?: unknown }).mark);
    const homeMcp = shown.mcp === "home" ? homeMcpOf(adapter) ?? undescribed(kind, adapter).homeMcp : null;
    facts = { description: { kind, ...shown, mark: mark.success ? mark.data : null }, executable, usage, homeMcp };
  }
  known.set(adapter, facts);
  return facts;
}

/** The facts of the adapter loaded for `kind`, or null when there is none. */
export function factsOf(adapters: Readonly<Record<string, AgentAdapter>>, kind: string): AdapterFacts | null {
  const adapter = Object.hasOwn(adapters, kind) ? adapters[kind] : undefined;
  return adapter ? describeAdapter(kind, adapter) : null;
}

/** What to say about an agent no adapter is loaded for. */
export function adapterMissing(kind: string): string {
  return `No adapter for ${kind} is loaded in this daemon. Add it to the adapters file and restart the daemon, or choose another agent`;
}
