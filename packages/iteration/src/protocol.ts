/**
 * Wire protocol of @devroll/iteration: threads, messages, agent sessions and agent homes.
 * Browser-safe (zod only). Frozen contract: change only together with server, client and UI.
 */
import { z } from "zod";

export const ITERATION_SCHEMA_VERSION = 1;

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{5,63}$/);
const timestamp = z.string().datetime();
const text = z.string().min(1).max(20_000);

/** The agents every daemon has. A daemon may load more: see `agentKindSchema`. */
export const KNOWN_AGENT_KINDS = Object.freeze(["claude-code", "codex"] as const);
/**
 * Names an agent CLI: one of `KNOWN_AGENT_KINDS`, or the kind of an adapter the daemon loaded. A lower-case slug of a
 * letter, then letters, digits and single hyphens, 40 characters at most.
 */
export const agentKindSchema = z.string().regex(/^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,39}$/);
export const permissionPresetSchema = z.enum(["edit", "read-only"]);
export const threadStatusSchema = z.enum(["open", "working", "needs-info", "done", "archived"]);
export const threadKindSchema = z.enum(["chat", "comment", "choose_variant"]);

export const boundingBoxSchema = z.object({ x: z.number(), y: z.number(), width: z.number().nonnegative(), height: z.number().nonnegative() });
export const sourceLocationSchema = z.object({ path: z.string().min(1).max(1024), line: z.number().int().positive(), column: z.number().int().positive() });

/** What a pick in a page resolves to. Same fields as Iterbar's feedback target. */
export const targetSchema = z.object({
  selector: z.string().min(1).max(2048),
  textExcerpt: z.string().max(200),
  boundingBox: boundingBoxSchema,
  sourceLocation: sourceLocationSchema.nullable(),
});

export const attachmentSchema = z.object({
  id,
  kind: z.literal("screenshot"),
  mediaType: z.literal("image/png"),
  byteLength: z.number().int().positive().max(10 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Context attached to a user message. `surface` is product-defined and opaque to this package. */
export const messageContextSchema = z.object({
  pageUrl: z.string().max(4096).nullable(),
  target: targetSchema.nullable(),
  activeVariants: z.record(z.string(), z.string()),
  viewportWidth: z.number().int().positive().nullable(),
  /** Product data, e.g. Designplane's `{ frameId, filePath }`. Rendered to the agent as JSON. */
  surface: z.record(z.string(), z.unknown()).nullable(),
});

export const authorSchema = z.object({ kind: z.enum(["user", "agent"]), name: z.string().min(1).max(100).nullable() });

export const messageSchema = z.object({
  id,
  author: authorSchema,
  text,
  createdAt: timestamp,
  context: messageContextSchema.nullable(),
  attachments: z.array(attachmentSchema).max(8),
  /** Set on agent messages written by a built-in session turn. */
  turnId: id.nullable(),
  /**
   * When an agent had this message of the user. Null while it waits for an agent from outside; absent when nobody
   * kept count: a message of an older daemon, or one the built-in agent has not been given yet.
   */
  readAt: timestamp.nullable().optional(),
  /** The agent that read it. */
  readBy: z.string().min(1).max(100).optional(),
  /** The delivery it was read in, so that a confirmation sent twice counts once. */
  deliveryId: id.optional(),
});

export const agentChoiceSchema = z.object({
  agent: agentKindSchema,
  /** Id of an agent home, or null for the CLI's default home. */
  homeId: id.nullable(),
  model: z.string().min(1).max(100).nullable(),
  permission: permissionPresetSchema,
});

/** Who gets the user's messages: the agent the daemon runs, or one from outside that waits for them. */
export const recipientSchema = z.enum(["built-in", "outside"]);

export const claimSchema = z.object({ by: z.string().min(1).max(100), expiresAt: timestamp });

/**
 * A line in the conversation that is not a message: something that happened to the agent's session. `kind` is open
 * so that a client shows `text` for a kind it does not know; today "compacted" and "agent-changed".
 */
export const threadMarkerSchema = z.object({
  id,
  kind: z.string().min(1).max(40),
  /** The line in plain words, for clients and tools that only show text. */
  text: z.string().min(1).max(500),
  createdAt: timestamp,
  /** The message the line follows; null when it comes before the first one. */
  afterMessageId: id.nullable(),
});

const tokenCount = z.number().int().nonnegative();

/** What a turn, or a thread's turns together, used. `inputTokens` counts cached tokens too. */
export const usageFiguresSchema = z.object({
  inputTokens: tokenCount,
  /** The part of `inputTokens` read from the cache; null when the CLI does not say. */
  cachedInputTokens: tokenCount.nullable(),
  outputTokens: tokenCount,
  /** Null when the CLI reports no cost. */
  costUsd: z.number().nonnegative().nullable(),
});

/**
 * A one-colour mark of an agent: one SVG path. Both strings are checked here because an adapter that is not built in
 * supplies them: a numeric view box, and path data made of path commands and numbers only.
 */
export const agentMarkSchema = z.object({
  viewBox: z.string().regex(/^-?\d+(?:\.\d+)?(?: -?\d+(?:\.\d+)?){3}$/),
  path: z.string().min(1).max(20_000).regex(/^[MmZzLlHhVvCcSsQqTtAa0-9eE .,+-]+$/),
});

const command = z.string().min(1).max(300).nullable();

/** What a daemon says about an agent it can run, so that a client needs no table of agents of its own. */
export const agentDescriptionSchema = z.object({
  kind: agentKindSchema,
  /** The name people know the agent by, such as "Claude Code". */
  displayName: z.string().min(1).max(60),
  shortName: z.string().min(1).max(30),
  /** The environment variable that points the CLI at a home directory, and what the directory holds; null when unknown. */
  home: z.object({
    variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(100),
    hint: z.string().min(1).max(300),
    /** A directory to suggest for another home. */
    example: z.string().min(1).max(200).optional(),
  }).nullable(),
  /** Commands a person runs in a terminal; null where there is none. */
  commands: z.object({ install: command, signIn: command, update: command }),
  /** Models to offer besides the CLI's default. */
  models: z.array(z.object({ id: z.string().min(1).max(100), label: z.string().min(1).max(100) })).max(50),
  /** `session`: the product's tools are given with each session. `home`: they are registered in each home. */
  mcp: z.enum(["session", "home"]),
  /** Which changes of a thread's agent choice keep its conversation with this agent. */
  sessionKeeps: z.object({ model: z.boolean(), permission: z.boolean() }),
  permissions: z.array(permissionPresetSchema).min(1).max(2),
  /** The oldest CLI version that works here. */
  versionFloor: z.string().min(1).max(40),
  mark: agentMarkSchema.nullable(),
});

/** What is known about a thread's built-in agent session, kept up to date as turns end. */
export const sessionInfoSchema = z.object({
  /** The model the CLI named when the session started; null when it named none. */
  model: z.string().max(200).nullable(),
  /** Turns that reported what they used. */
  turns: z.number().int().nonnegative(),
  /** The newest turn's figures; null when that turn reported none. */
  lastTurn: usageFiguresSchema.nullable(),
  /** Every turn of the thread together, whichever agent ran it. */
  total: usageFiguresSchema,
  /**
   * The size of the agent's conversation after the newest turn: what its last model call read, cached tokens
   * included. Null or absent when the CLI does not say.
   */
  contextTokens: tokenCount.nullable().optional(),
  /** The model's context window, when the CLI reports it. */
  contextWindow: tokenCount.nullable().optional(),
  updatedAt: timestamp,
});

export const threadSchema = z.object({
  schemaVersion: z.literal(ITERATION_SCHEMA_VERSION),
  id,
  kind: threadKindSchema,
  title: z.string().max(200),
  status: threadStatusSchema,
  /** Where the thread is pinned; null for general chat. */
  anchor: messageContextSchema.nullable(),
  /** For kind "choose_variant". */
  choice: z.object({ slot: z.string().min(1), variant: z.string().min(1) }).nullable(),
  messages: z.array(messageSchema),
  /** Built-in session settings; null until the owner sends with a built-in agent. */
  agent: agentChoiceSchema.nullable(),
  /** Opaque token to resume the CLI conversation. Server-side only: stripped from API responses. */
  resumeToken: z.string().nullable().optional(),
  /**
   * The side the thread belongs to, from its first message to its last: the project's choice when the thread was made,
   * or where the user moved it since. Absent when nobody had chosen, and in older threads: see `threadSide`.
   */
  recipient: recipientSchema.optional(),
  /** Lease held by an external agent working this thread through MCP or the CLI. */
  claim: claimSchema.nullable(),
  /** Turn that can be undone, if any. */
  lastTurnId: id.nullable(),
  /** Whether that turn changed any project paths. Older daemons only report the checkpoint id. */
  lastTurnChanged: z.boolean().optional(),
  /** Product state captured before this turn, for undo after a restart. Server-side only. */
  lastTurnUndoData: z.string().optional(),
  /**
   * The built-in turn under way, from the message that started it until its end is recorded. One still here when
   * the daemon starts was cut short. Server-side only: stripped from API responses.
   */
  activeTurnId: id.nullable().optional(),
  /** Lines between the messages, oldest first. Absent in threads written before there were any. */
  markers: z.array(threadMarkerSchema).optional(),
  /** Model and usage of the built-in agent's turns; absent or null before the first one. */
  session: sessionInfoSchema.nullable().optional(),
  /** The agent's next session starts blank, so its first prompt carries the thread so far as text. */
  handoffPending: z.boolean().optional(),
  /** Files the built-in agent's tools changed, project-relative where possible, newest last. */
  changedFiles: z.array(z.string().min(1).max(1024)).max(40).optional(),
  /** What the CLI last reported for a conversation it counts as a whole. Server-side only: stripped from API responses. */
  usageBaseline: z.object({ inputTokens: tokenCount, cachedInputTokens: tokenCount.nullable(), outputTokens: tokenCount }).nullable().optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

export const agentHomeSchema = z.object({
  id,
  agent: agentKindSchema,
  label: z.string().min(1).max(60),
  /** Absolute directory, or null for the CLI's default home. */
  directory: z.string().min(1).max(1024).nullable(),
});

export const agentHomeStatusSchema = agentHomeSchema.extend({
  installed: z.boolean(),
  version: z.string().nullable(),
  meetsVersionFloor: z.boolean(),
  signedIn: z.boolean().nullable(),
  account: z.string().nullable(),
  /** Whether the product's MCP server is registered in this home (Codex), or always true where it is passed per session. */
  mcpRegistered: z.boolean().nullable(),
  error: z.string().nullable(),
  /**
   * Which changes of a thread's agent choice keep its conversation with this home's agent. Another agent or home
   * never does. Absent from a daemon that does not say.
   */
  sessionKeeps: z.object({ model: z.boolean(), permission: z.boolean() }).optional(),
  /** False for a home whose agent this daemon has no adapter for: it is listed, and cannot run. Absent means loaded. */
  adapterLoaded: z.boolean().optional(),
});

/** Live turn state, kept in memory by the server and replayed to a client that connects mid-turn. */
export const turnStateSchema = z.object({
  threadId: id,
  turnId: id,
  status: z.enum(["running", "awaiting-approval", "completed", "cancelled", "failed"]),
  /** Text of the agent message being written. */
  draftText: z.string(),
  tools: z.array(z.object({ toolCallId: z.string(), name: z.string(), summary: z.string(), ok: z.boolean().nullable() })),
  approval: z.object({ approvalId: z.string(), toolName: z.string(), summary: z.string() }).nullable(),
  startedAt: timestamp,
});

/* ---- HTTP: every path is relative to the mount prefix (default "/iteration"). GET, POST, DELETE only. ---- */

export const iterationEndpoints = Object.freeze({
  listThreads: { method: "GET", path: "/threads" },
  createThread: { method: "POST", path: "/threads" },
  getThread: { method: "GET", path: "/threads/:threadId" },
  deleteThread: { method: "DELETE", path: "/threads/:threadId" },
  /** multipart: part `message` (JSON postMessageRequest), optional parts `screenshot` (image/png), repeated. */
  postMessage: { method: "POST", path: "/threads/:threadId/messages" },
  setStatus: { method: "POST", path: "/threads/:threadId/status" },
  setAgent: { method: "POST", path: "/threads/:threadId/agent" },
  claim: { method: "POST", path: "/threads/:threadId/claim" },
  release: { method: "DELETE", path: "/threads/:threadId/claim" },
  cancelTurn: { method: "POST", path: "/threads/:threadId/cancel" },
  undoTurn: { method: "POST", path: "/threads/:threadId/undo" },
  respondApproval: { method: "POST", path: "/threads/:threadId/approvals/:approvalId" },
  getAttachment: { method: "GET", path: "/threads/:threadId/attachments/:attachmentId" },
  listTurns: { method: "GET", path: "/turns" },
  listAgentHomes: { method: "GET", path: "/agent-homes" },
  addAgentHome: { method: "POST", path: "/agent-homes" },
  updateAgentHome: { method: "POST", path: "/agent-homes/:homeId" },
  removeAgentHome: { method: "DELETE", path: "/agent-homes/:homeId" },
  registerMcp: { method: "POST", path: "/agent-homes/:homeId/register-mcp" },
  getDefaults: { method: "GET", path: "/defaults" },
  setDefaults: { method: "POST", path: "/defaults" },
  /** Answers with the messages that wait for an agent from outside, as soon as there are any. */
  waitForMessages: { method: "POST", path: "/wait" },
  /** Confirms that an agent has messages: only then do they count as read. */
  confirmRead: { method: "POST", path: "/threads/:threadId/read" },
  listOutsideAgents: { method: "GET", path: "/outside-agents" },
} as const);

export const createThreadRequestSchema = z.object({
  kind: threadKindSchema,
  title: z.string().max(200).optional(),
  anchor: messageContextSchema.nullable().optional(),
  choice: z.object({ slot: z.string().min(1), variant: z.string().min(1) }).nullable().optional(),
  agent: agentChoiceSchema.nullable().optional(),
  /** The side the user saw chosen when writing. Left out, the thread takes the project's choice. */
  recipient: recipientSchema.optional(),
});

export const postMessageRequestSchema = z.object({
  text,
  author: authorSchema,
  context: messageContextSchema.nullable().optional(),
  /** true: start or continue a built-in agent turn with this message. false: store only (external agents wait for it). */
  runAgent: z.boolean(),
  /** The user takes the thread away from the agents outside with this message. The project's choice stays as it is. */
  moveTo: z.literal("built-in").optional(),
  /** Idempotency key; a repeat returns the first result. */
  clientMessageId: id,
});

/** `undoTurn`: the body may be left out, which undoes the thread's last turn and confirms nothing. */
export const undoTurnRequestSchema = z.object({
  /** The turn the caller means to undo. When it is no longer the thread's last turn, nothing is undone. */
  turnId: id.optional(),
  /** Agrees to put the whole project folder back, for a turn recorded without what it changed. */
  wholeFolder: z.boolean().optional(),
  /** Agrees to also put back the files somebody else may have changed during the turn: all, or the paths the user was shown. */
  ambiguous: z.union([z.boolean(), z.array(z.string())]).optional(),
});
export const setStatusRequestSchema = z.object({
  status: threadStatusSchema,
  /** Who sets it. A thread an agent is done with stays open while a message waits in it that no agent has yet. */
  author: authorSchema.shape.kind.optional(),
});
export const claimRequestSchema = z.object({ by: z.string().min(1).max(100), ttlSeconds: z.number().int().min(30).max(3600) });
export const approvalResponseSchema = z.object({ behavior: z.enum(["allow", "deny"]), message: z.string().max(2000).optional() });
export const addAgentHomeRequestSchema = z.object({ agent: agentKindSchema, label: z.string().min(1).max(60), directory: z.string().min(1).max(1024).nullable() });
/** The project's defaults. `recipient` is absent until it was chosen, which means the built-in agent. */
export const defaultsSchema = z.object({ agent: agentChoiceSchema.nullable(), recipient: recipientSchema.optional() });
/** `setDefaults`: the fields to change, one at least. The others stay as they are. */
export const setDefaultsRequestSchema = z.union([defaultsSchema, z.object({ recipient: recipientSchema })]);

/** Longest time one `waitForMessages` request stays open. A longer wait is made of several. */
export const MAX_WAIT_REQUEST_MS = 25_000;
export const waitForMessagesRequestSchema = z.object({
  /** The name the user sees while this agent listens. */
  agent: z.string().min(1).max(100),
  timeoutMs: z.number().int().min(0).max(MAX_WAIT_REQUEST_MS),
  threadId: id.optional(),
  /** Only threads updated after this time. */
  after: timestamp.optional(),
});
export const confirmReadRequestSchema = z.object({
  agent: z.string().min(1).max(100),
  /** From `waitForMessages`; an id of its own for an agent that read the thread by itself. */
  deliveryId: id,
  messageIds: z.array(id).min(1).max(500),
});
/** An agent from outside that waits for messages, or did a moment ago. */
export const outsideAgentSchema = z.object({ name: z.string().min(1).max(100), lastSeenAt: timestamp });

/* ---- WebSocket events, published on the daemon's shared event hub. ---- */

export const iterationEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thread.created"), thread: threadSchema }),
  z.object({ type: z.literal("thread.updated"), thread: threadSchema }),
  z.object({ type: z.literal("thread.deleted"), threadId: id }),
  z.object({ type: z.literal("turn.updated"), turn: turnStateSchema }),
  z.object({ type: z.literal("turn.delta"), threadId: id, turnId: id, text: z.string() }),
  z.object({ type: z.literal("agent-homes.updated") }),
  /** Another recipient was chosen. */
  z.object({ type: z.literal("defaults.updated"), defaults: defaultsSchema }),
  /** An agent from outside began to listen, or is gone. */
  z.object({ type: z.literal("outside-agents.updated"), agents: z.array(outsideAgentSchema) }),
]);

/** Error codes in `{ schemaVersion, error: { code, message } }` bodies. */
export const iterationErrorCodes = [
  "thread_not_found", "turn_running", "no_turn_running", "thread_claimed", "agent_not_set", "agent_unavailable",
  "session_limit", "approval_not_found", "nothing_to_undo", "home_not_found", "invalid_home", "invalid_request",
  "outside_agent_chosen",
] as const;

export type AgentKind = z.infer<typeof agentKindSchema>;
export type PermissionPreset = z.infer<typeof permissionPresetSchema>;
export type ThreadStatus = z.infer<typeof threadStatusSchema>;
export type ThreadKind = z.infer<typeof threadKindSchema>;
export type Target = z.infer<typeof targetSchema>;
export type Attachment = z.infer<typeof attachmentSchema>;
export type MessageContext = z.infer<typeof messageContextSchema>;
export type Message = z.infer<typeof messageSchema>;
export type AgentChoice = z.infer<typeof agentChoiceSchema>;
export type Thread = z.infer<typeof threadSchema>;
export type ThreadMarker = z.infer<typeof threadMarkerSchema>;
export type UsageFigures = z.infer<typeof usageFiguresSchema>;
export type SessionInfo = z.infer<typeof sessionInfoSchema>;
export type AgentHome = z.infer<typeof agentHomeSchema>;
export type AgentMark = z.infer<typeof agentMarkSchema>;
export type AgentDescription = z.infer<typeof agentDescriptionSchema>;
export type AgentHomeStatus = z.infer<typeof agentHomeStatusSchema>;
export type Recipient = z.infer<typeof recipientSchema>;
export type IterationDefaults = z.infer<typeof defaultsSchema>;
export type OutsideAgent = z.infer<typeof outsideAgentSchema>;
export type WaitForMessagesRequest = z.infer<typeof waitForMessagesRequestSchema>;
export type ConfirmReadRequest = z.infer<typeof confirmReadRequestSchema>;
export type TurnState = z.infer<typeof turnStateSchema>;
export type IterationEvent = z.infer<typeof iterationEventSchema>;
export type CreateThreadRequest = z.infer<typeof createThreadRequestSchema>;
export type PostMessageRequest = z.infer<typeof postMessageRequestSchema>;
export type UndoTurnRequest = z.infer<typeof undoTurnRequestSchema>;
export type IterationErrorCode = (typeof iterationErrorCodes)[number];
