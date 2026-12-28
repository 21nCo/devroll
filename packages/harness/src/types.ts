/** Public contract of @devroll/harness. Frozen: change only with every consumer. */

/** The adapters this package ships. */
export type KnownAgentKind = "claude-code" | "codex";

/**
 * Names an agent CLI. Open: any adapter may bring its own kind, a lower-case slug such as `my-agent`
 * (see `AGENT_KIND_PATTERN`). The two known kinds stay as literals for completion.
 */
export type AgentKind = KnownAgentKind | (string & {});

/** Where the agent CLI keeps its sign-in and settings. `directory: null` is the CLI's default home. */
export interface AgentHome {
  readonly agent: AgentKind;
  readonly directory: string | null;
}

/** `edit`: file edits inside `cwd`. `read-only`: no writes. Neither ever maps to a bypass flag. */
export type PermissionPreset = "edit" | "read-only";

export interface McpServerSpec {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface AgentAttachment {
  /** Absolute path of an image file the agent should look at. */
  readonly path: string;
  readonly mediaType: "image/png" | "image/jpeg";
}

export interface AgentUserMessage {
  readonly text: string;
  readonly attachments?: readonly AgentAttachment[];
}

export interface AgentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  /** Input tokens written to the cache, when the CLI says. */
  readonly cacheCreationInputTokens?: number;
  readonly costUsd?: number;
  /**
   * The size of the conversation now: every input token of the turn's last model call, cached ones included.
   * Absent when the CLI reports only sums over a turn's calls.
   */
  readonly contextTokens?: number;
  /** The model's context window in tokens, when the CLI reports it. */
  readonly contextWindow?: number;
}

export type ApprovalDecision =
  | { readonly behavior: "allow" }
  | { readonly behavior: "deny"; readonly message?: string };

/** Normalised events. `turnId` is assigned by the session for each `send`. */
export type AgentEvent =
  | { readonly type: "session.started"; readonly sessionId: string; readonly resumeToken: string; readonly model: string | null; readonly cliVersion: string | null }
  | { readonly type: "turn.started"; readonly turnId: string }
  | { readonly type: "message.delta"; readonly turnId: string; readonly messageId: string; readonly text: string }
  | { readonly type: "message.completed"; readonly turnId: string; readonly messageId: string; readonly text: string; readonly final: boolean }
  | { readonly type: "tool.started"; readonly turnId: string; readonly toolCallId: string; readonly name: string; readonly summary: string }
  | { readonly type: "tool.completed"; readonly turnId: string; readonly toolCallId: string; readonly ok: boolean; readonly summary: string }
  | { readonly type: "approval.requested"; readonly turnId: string; readonly approvalId: string; readonly toolName: string; readonly summary: string; readonly input: unknown }
  | { readonly type: "approval.resolved"; readonly turnId: string; readonly approvalId: string; readonly behavior: "allow" | "deny" }
  /** The CLI replaced the conversation so far with a summary. `preTokens` and `postTokens` are the conversation's size before and after, when the CLI says. */
  | { readonly type: "context.compacted"; readonly turnId: string | null; readonly trigger: "auto" | "manual" | null; readonly preTokens: number | null; readonly postTokens: number | null }
  | { readonly type: "notice"; readonly turnId: string | null; readonly level: "info" | "warning"; readonly text: string }
  | { readonly type: "turn.completed"; readonly turnId: string; readonly status: "completed" | "cancelled" | "failed"; readonly usage: AgentUsage | null; readonly error: string | null }
  | { readonly type: "session.ended"; readonly reason: "closed" | "cancelled" | "crashed"; readonly error: string | null };

export interface AgentCapabilities {
  /** The CLI can ask the host before an action (Claude Code: yes; Codex exec: no). */
  readonly approvals: boolean;
  /** Text arrives in deltas (Claude Code: yes; Codex exec: whole messages only). */
  readonly streamingText: boolean;
  /** MCP servers can be given per session (Claude Code: yes; Codex: read from its home). */
  readonly sessionMcpServers: boolean;
  /** The permission preset can change between turns of one session. */
  readonly presetChangeable: boolean;
}

export interface CreateAgentSessionOptions {
  readonly adapter: AgentAdapter;
  readonly cwd: string;
  readonly home?: string | null;
  readonly model?: string | null;
  readonly permission: PermissionPreset;
  readonly mcpServers?: Readonly<Record<string, McpServerSpec>>;
  /** Token from an earlier `session.started`, to continue that conversation. */
  readonly resumeToken?: string | null;
  /** Extra environment variables to pass through, by name. The default allow list is fixed. */
  readonly envAllowlist?: readonly string[];
  readonly appendSystemPrompt?: string;
  readonly signal?: AbortSignal;
  /** Test seam: path of the executable to run instead of the adapter's default. */
  readonly executable?: string;
}

export interface AgentSession {
  readonly id: string;
  readonly capabilities: AgentCapabilities;
  /** Single consumer. Ends after `session.ended`. */
  readonly events: AsyncIterable<AgentEvent>;
  /** Starts a turn. Rejects if a turn is running. Resolves with the turn id once the CLI has the message. */
  send(message: AgentUserMessage): Promise<string>;
  respond(approvalId: string, decision: ApprovalDecision): Promise<void>;
  /** Stops the running turn. The session stays usable when the CLI allows it. */
  cancelTurn(): Promise<void>;
  /** Stops the whole process group and waits until it is gone. Idempotent. */
  close(): Promise<void>;
  readonly closed: Promise<void>;
}

export interface AgentProbe {
  readonly installed: boolean;
  readonly version: string | null;
  readonly meetsVersionFloor: boolean;
  readonly signedIn: boolean | null;
  readonly account: string | null;
  readonly error: string | null;
}

export interface AgentModelSuggestion {
  /** What is passed as `model`. */
  readonly id: string;
  readonly label: string;
}

/** A one-colour mark: one SVG path drawn filled. Consumers must validate both strings before putting them in a page. */
export interface AgentMark {
  /** Four numbers, such as `0 0 256 256`. */
  readonly viewBox: string;
  /** SVG path data only: commands and numbers. */
  readonly path: string;
}

/** How to read the figures of `turn.completed`, so a host can add turns up without knowing the CLI. */
export interface AgentUsageReporting {
  /** Whether `inputTokens` already counts `cachedInputTokens`. */
  readonly cachedInInput: boolean;
  /** Token figures are of the turn alone, or of the whole conversation so far. */
  readonly tokens: "turn" | "conversation";
  /** The cost is of the turn alone, or adds up while the CLI process lives. */
  readonly cost: "turn" | "process";
}

/**
 * What a host needs to show and set up an agent without a table of its own. Plain data: it can be sent as JSON.
 */
export interface AgentDescription {
  /** The name people know the agent by, such as `Claude Code`. */
  readonly displayName: string;
  /** For tight places, such as `Claude`. */
  readonly shortName: string;
  readonly home: {
    /** The environment variable the CLI reads its home directory from. */
    readonly variable: string;
    /** One line on what the directory holds. */
    readonly hint: string;
    /** A directory to suggest for another home, such as `~/.claude-work`. */
    readonly example?: string;
  };
  /** The executable looked up on `PATH` when none is given. */
  readonly executable: string;
  /** Commands a person runs in a terminal; `null` where there is none. */
  readonly commands: { readonly install: string | null; readonly signIn: string | null; readonly update: string | null };
  /** Models to offer besides the CLI's default. May be empty. */
  readonly models: readonly AgentModelSuggestion[];
  /** `session`: MCP servers are given with each session. `home`: the CLI reads them from its home (see `AgentAdapter.homeMcp`). */
  readonly mcp: "session" | "home";
  /** Which changes a conversation survives when it is resumed in a new session. */
  readonly sessionKeeps: { readonly model: boolean; readonly permission: boolean };
  readonly permissions: readonly PermissionPreset[];
  readonly versionFloor: string;
  readonly usage: AgentUsageReporting;
  readonly mark?: AgentMark;
}

/** For a CLI that reads MCP servers from its home: the commands of the CLI that add and list them. */
export interface AgentHomeMcp {
  /** Arguments that register a stdio server under `name`, started by `command` (executable first). */
  readonly addArgs: (name: string, command: readonly string[]) => readonly string[];
  /** Arguments that print the registered servers. */
  readonly listArgs: readonly string[];
  /** Whether that output names the server. Without it the host looks for the name in JSON or in the first column. */
  readonly lists?: (output: string, name: string) => boolean;
}

/**
 * Implemented by `@devroll/harness/claude-code` and `@devroll/harness/codex`, and by any adapter written with
 * `defineAgentAdapter`.
 */
export interface AgentAdapter {
  readonly kind: AgentKind;
  readonly capabilities: AgentCapabilities;
  /** @deprecated Read `description.versionFloor`. Kept in step with it. */
  readonly versionFloor: string;
  /** Names, commands and behaviour for hosts. Adapters from before it existed have none. */
  readonly description?: AgentDescription;
  /** Present when `description.mcp` is `home`. */
  readonly homeMcp?: AgentHomeMcp;
  /** Internal driver; `createAgentSession` calls it. */
  readonly start: (options: Omit<CreateAgentSessionOptions, "adapter">) => AgentSession;
  readonly probe: (options: { readonly home?: string | null; readonly executable?: string; readonly signal?: AbortSignal }) => Promise<AgentProbe>;
}
