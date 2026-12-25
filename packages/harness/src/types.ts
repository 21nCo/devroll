/** Public contract of @harnessfn/core. Frozen: change only with every consumer. */

export type AgentKind = "claude-code" | "codex";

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
  readonly costUsd?: number;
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

/** Implemented by `@harnessfn/core/claude-code` and `@harnessfn/core/codex`. */
export interface AgentAdapter {
  readonly kind: AgentKind;
  readonly capabilities: AgentCapabilities;
  readonly versionFloor: string;
  /** Internal driver; `createAgentSession` calls it. */
  readonly start: (options: Omit<CreateAgentSessionOptions, "adapter">) => AgentSession;
  readonly probe: (options: { readonly home?: string | null; readonly executable?: string; readonly signal?: AbortSignal }) => Promise<AgentProbe>;
}

export declare function createAgentSession(options: CreateAgentSessionOptions): AgentSession;
export declare function probeAgent(options: { readonly adapter: AgentAdapter; readonly home?: string | null; readonly executable?: string; readonly signal?: AbortSignal }): Promise<AgentProbe>;
