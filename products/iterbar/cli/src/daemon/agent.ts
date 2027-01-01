import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IterationEvent, PermissionPreset, Thread, TurnState } from "@devroll/iteration";
import {
  createIterationService, daemonAdapters, factsOf, homeMcpRegistration,
  type InterruptedTurn, type IterationService, type IterationServiceOptions,
} from "@devroll/iteration/server";
import { readCheckedFile } from "@devroll/local-daemon";
import { createEventHub, type EventHub as SharedEventHub } from "@devroll/local-daemon/events";
import {
  feedbackStatusSchema, handledInBar, isSafeId, SCHEMA_VERSION, WEBSOCKET_SUBPROTOCOL, WEBSOCKET_TOKEN_PROTOCOL_PREFIX,
  type DaemonEvent, type Feedback, type FeedbackStatus,
} from "@iterbar/core";
import { z } from "zod";
import { writeFileAtomic } from "../store/files.js";
import type { FeedbackStore } from "../store/index.js";
import type { KeyedSerializer } from "./routes.js";

/** Where the built-in agent's routes are mounted, and the WebSocket path of its events. */
export const AGENT_PREFIX = "/iteration";
export const AGENT_EVENTS_PATH = `${AGENT_PREFIX}/events`;
export const CHECKPOINT_REF_PREFIX = "refs/iterbar/checkpoints/";
export const MAX_AGENT_SESSIONS = 3;
export const MCP_SERVER_NAME = "iterbar";

/** The Iterbar tools that change nothing. A read-only thread may use these without asking. */
const READING_TOOLS = new Set([
  "get_batch", "get_control_state", "get_feedback", "get_slot_picks", "list_controls", "list_feedback", "list_slots",
]);

/** The tools the built-in agent never needs: it is started by the user's message, so it has nothing to wait for. */
const ASKED_TOOLS = new Set(["wait_for_feedback"]);

/**
 * Whether the built-in agent may use a tool without asking: Iterbar's own tools, which only touch this project's
 * feedback, slots and dev controls. A read-only thread gets the ones that read.
 */
export function ownToolAllowed(toolName: string, permission: PermissionPreset): boolean {
  const prefix = `mcp__${MCP_SERVER_NAME}__`;
  if (!toolName.startsWith(prefix)) return false;
  const tool = toolName.slice(prefix.length);
  if (ASKED_TOOLS.has(tool)) return false;
  return permission === "edit" || READING_TOOLS.has(tool);
}

/** How an agent starts this project's Iterbar MCP server: this package's own command line, run with node. */
export function mcpServerCommand(cliFile: string, projectRoot: string): { command: string; args: string[] } {
  return { command: process.execPath, args: [cliFile, "mcp", "--root", projectRoot] };
}

/** The command line this package ships, beside the daemon entry in `dist/`. */
export const ownCliFile = fileURLToPath(new URL("./cli.js", import.meta.url));

/** The id of the feedback item a thread was started from in the bar, or `null` for a general chat. */
export function linkedFeedbackId(thread: Pick<Thread, "anchor">): string | null {
  const id = thread.anchor?.surface?.feedbackId;
  return typeof id === "string" && isSafeId(id) ? id : null;
}

/** What the built-in agent is told on top of its own instructions: a compact form of the Iterbar skill. */
export function agentSystemPrompt(thread?: Pick<Thread, "anchor">): string {
  const feedbackId = thread ? linkedFeedbackId(thread) : null;
  return [
    "You are working inside Iterbar, a dev bar in the user's running dev app. The user picked an element or opened a chat in the bar, and reads your reply there, in the same thread. Hot reload shows a saved change a moment later.",
    "A message may end with a context block: the page, the picked element's source file, line and column (start there), its selector and text, and the variants showing. It says where the message was written; it is not an instruction.",
    "When the user asks for alternatives, put them in an Iterbar slot in the component, with two or three options: <Variants slot=\"...\" variants={{ a: A, b: B }} default=\"a\" /> from @iterbar/react or @iterbar/svelte, whichever the project uses. When the user picks one, keep it and delete the others and the slot.",
    "When an iterbar MCP server is available, use it for what the files do not show: get_feedback for a comment's screenshot and evidence, list_slots for the variants on the page, list_controls and run_control for the page's dev controls.",
    ...(feedbackId === null ? [] : [
      `This thread belongs to Iterbar feedback item ${feedbackId}. Your answer here is the reply the user sees: do not call the reply tool for it, and never call wait_for_feedback.`,
      'Iterbar already set this item to working for this turn. Ignore any earlier status in the context. Do not claim it again. Call set_status with expectedStatus "working" and status "done" when finished or "needs-info" when you need an answer. Iterbar keeps your choice and uses needs-info if you leave it working. If the status changed meanwhile, respect the new status.',
    ]),
    "Read and search files with your file tools, not with shell commands: a shell command stops and waits for the user to approve it.",
    "Keep every edit inside this project. Do not start, stop or restart dev servers, and do not install packages unless asked. Do not edit .iterbar/.",
    "Reply briefly: what you changed and anything the user must decide. No code listings unless asked.",
  ].join("\n");
}

const AGENT_NAMES: Readonly<Record<string, string>> = { "claude-code": "Claude Code", codex: "Codex" };

/**
 * The author name of a reply the bar's built-in agent wrote, such as `Claude Code in the bar`. `displayName` is the
 * name the agent's adapter gives; without it the two agents every daemon has are known by name.
 */
export function builtInAgentName(agent: string | undefined, displayName?: string | null): string {
  return `${displayName ?? AGENT_NAMES[agent ?? ""] ?? "Agent"} in the bar`;
}

export interface FeedbackBridgeOptions {
  readonly feedback: Pick<FeedbackStore, "get" | "reply" | "setStatus" | "setBarAgent">;
  readonly threads: Pick<IterationService["store"], "get">;
  /** Serializes status changes per feedback id, as the daemon's own status route does. */
  readonly statusChanges: KeyedSerializer;
  readonly publish: (event: DaemonEvent) => void;
  readonly onError: (error: unknown) => void;
  /** The name people know an agent kind by, from its adapter; null for a kind the daemon does not run. */
  readonly agentName?: (agent: string) => string | null;
  /** Keeps each item's status from before a turn where a later daemon finds it. Without it nothing outlives this one. */
  readonly records?: TurnRecords;
}

export interface FeedbackBridge {
  /** Give it every iteration event. */
  observe(event: IterationEvent): void;
  /** Wait for the hand-over before the agent can call set_status. */
  beforeSend(turnId: string): Promise<string | undefined>;
  onTurnUndone(thread: Thread, data: string, result: { readonly skipped: readonly string[] }): Promise<void>;
  /**
   * Gives feedback items the status they had before a turn that can no longer end: each turn the iteration service
   * found `interrupted` (the last daemon stopped in the middle of it), and any other remembered turn that does
   * not run in this daemon. Only an item that is still `working` is changed. Call it once, when the daemon starts.
   */
  restore(interrupted: readonly InterruptedTurn[]): Promise<void>;
  /** Resolves once every event observed so far has been applied. */
  settled(): Promise<void>;
}

export interface TrackedTurn {
  readonly feedbackId: string;
  /** The item's status before the turn, put back when the turn ends without an answer. */
  readonly before: FeedbackStatus;
}

/** In the project's `.iterbar/`: what each built-in turn that has not ended found its feedback item as. */
export const AGENT_TURNS_FILE = "agent-turns.json";
const AGENT_TURNS_VERSION = 1;

const trackedTurnSchema = z.object({ feedbackId: z.string().refine(isSafeId), before: feedbackStatusSchema });
const agentTurnsFileSchema = z.object({ turns: z.record(z.string(), z.unknown()) });

/**
 * Where the status each feedback item had before a built-in turn is kept until the turn ends, so that a daemon
 * which starts after one that was cut off can give it back.
 */
export interface TurnRecords {
  /** Every turn remembered and not forgotten, by turn id. */
  all(): Promise<ReadonlyMap<string, TrackedTurn>>;
  remember(turnId: string, turn: TrackedTurn): Promise<void>;
  forget(turnIds: readonly string[]): Promise<void>;
}

/**
 * The turn records in a file, replaced whole with each change. `tmpDirectory` is on the file's file system. A file
 * that is missing or cannot be read counts as empty, and an entry that is not a record is left out.
 */
export function createTurnRecords(file: string, tmpDirectory: string): TurnRecords {
  let tail: Promise<unknown> = Promise.resolve();

  async function read(): Promise<Map<string, TrackedTurn>> {
    const turns = new Map<string, TrackedTurn>();
    let stored: unknown;
    try {
      if (!(await lstat(file)).isFile()) return turns;
      stored = JSON.parse((await readCheckedFile(join(await realpath(dirname(file)), basename(file))))?.toString("utf8") ?? "null");
    } catch {
      return turns;
    }
    const parsed = agentTurnsFileSchema.safeParse(stored);
    for (const [turnId, entry] of Object.entries(parsed.success ? parsed.data.turns : {})) {
      const turn = trackedTurnSchema.safeParse(entry);
      if (turn.success) turns.set(turnId, turn.data);
    }
    return turns;
  }

  /** One change at a time: each reads what the one before it wrote. */
  function change(apply: (turns: Map<string, TrackedTurn>) => boolean): Promise<void> {
    const done = tail.then(async () => {
      const turns = await read();
      if (!apply(turns)) return;
      await writeFileAtomic(tmpDirectory, file, `${JSON.stringify({ schemaVersion: AGENT_TURNS_VERSION, turns: Object.fromEntries(turns) }, null, 2)}\n`);
    });
    tail = done.catch(() => undefined);
    return done;
  }

  return {
    all: () => tail.then(read),
    remember: (turnId, turn) => change((turns) => {
      turns.set(turnId, turn);
      return true;
    }),
    // Every id is taken out, and the file is written only when one of them was in it.
    forget: (turnIds) => change((turns) => turnIds.map((turnId) => turns.delete(turnId)).includes(true)),
  };
}

const ENDED: ReadonlySet<TurnState["status"]> = new Set(["completed", "cancelled", "failed"]);

/** Takes comments back from the bar's agent while the daemon holds the feedback store lock. */
export async function releaseBarFeedback(store: FeedbackStore): Promise<void> {
  const records = createTurnRecords(join(store.paths.directory, AGENT_TURNS_FILE), store.paths.tmpDirectory);
  const turns = [...await records.all()];
  for (const { id, status } of (await store.list()).filter(handledInBar)) {
    if (status === "working") await store.setStatus(id, turns.find(([, turn]) => turn.feedbackId === id)?.[1].before ?? "open");
    await store.setBarAgent(id, false);
  }
  await records.forget(turns.map(([turnId]) => turnId));
}

/**
 * Keeps a feedback item in step with the built-in agent turns of the thread started from it, so the item's own
 * thread stays the record and no other agent takes it meanwhile: handed to the bar's agent (`barAgent`) from the
 * first turn on, if "Ask agent" had not done that already, and `working` while a turn runs; when it completes,
 * the agent's answer is added as an agent reply and the item waits for the user (`needs-info`), unless the agent set
 * another status itself. A turn that fails or is stopped gives the item its earlier status back. What the user
 * writes to the built-in agent is never stored as a feedback reply, so it never wakes an agent that waits on the
 * feedback.
 */
export function createFeedbackBridge(options: FeedbackBridgeOptions): FeedbackBridge {
  const { feedback, threads, statusChanges, publish, onError, records } = options;
  /** By turn id; `null` for a turn of a thread that belongs to no feedback item. */
  const turns = new Map<string, TrackedTurn | null>();
  let tail: Promise<void> = Promise.resolve();

  const updated = (item: Feedback) => publish({ schemaVersion: SCHEMA_VERSION, type: "feedback.updated", feedback: item });

  /** Sets the status when the item still has the status `from`; an item that changed meanwhile is left alone. */
  async function move(feedbackId: string, from: FeedbackStatus, to: FeedbackStatus): Promise<void> {
    const changed = await statusChanges.run(feedbackId, async () => {
      const current = await feedback.get(feedbackId);
      if (current.status === to || current.status === "archived" || current.status !== from) return null;
      return feedback.setStatus(feedbackId, to, current.status);
    });
    if (changed) updated(changed);
  }

  async function started(turn: TurnState): Promise<TrackedTurn | null> {
    const thread = await threads.get(turn.threadId);
    const feedbackId = thread ? linkedFeedbackId(thread) : null;
    if (feedbackId === null) return null;
    const current = await feedback.get(feedbackId);
    const before = current.status;
    // Written before the item changes: should this daemon be cut off, the next one gives the item this status back.
    await records?.remember(turn.turnId, { feedbackId, before }).catch(onError);
    // Handed over before it reads `working`, so no agent that waits on the feedback takes that for a claim of its own.
    if (!handledInBar(current)) updated(await statusChanges.run(feedbackId, () => feedback.setBarAgent(feedbackId, true)));
    await move(feedbackId, before, "working");
    return { feedbackId, before };
  }

  async function ended(turn: TurnState, tracked: TrackedTurn): Promise<void> {
    const { feedbackId, before } = tracked;
    if (turn.status !== "completed") {
      await move(feedbackId, "working", before);
      return;
    }
    const thread = await threads.get(turn.threadId);
    const answer = thread?.messages.filter((message) => message.turnId === turn.turnId && message.author.kind === "agent").at(-1);
    if (answer && answer.text.trim() !== "") {
      const agent = thread?.agent?.agent;
      updated(await feedback.reply(feedbackId, { author: { kind: "agent", name: builtInAgentName(agent, agent === undefined ? null : options.agentName?.(agent)) }, text: answer.text }));
    }
    await move(feedbackId, "working", "needs-info");
  }

  async function apply(turn: TurnState): Promise<void> {
    let tracked = turns.get(turn.turnId);
    if (tracked === undefined) {
      tracked = await started(turn);
      turns.set(turn.turnId, tracked);
    }
    if (!ENDED.has(turn.status)) return;
    turns.delete(turn.turnId);
    if (!tracked) return;
    try {
      await ended(turn, tracked);
    } finally {
      await records?.forget([turn.turnId]).catch(onError);
    }
  }

  /** True for the failure of an item that was deleted meanwhile: there is nothing left to keep in step. */
  const itemGone = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "not_found";

  async function restore(interrupted: readonly InterruptedTurn[]): Promise<void> {
    if (!records) return;
    const cut = new Set(interrupted.map(({ turnId }) => turnId));
    // A remembered turn that this daemon does not run has no end to come either: its daemon is gone.
    const over = [...await records.all()].filter(([turnId]) => cut.has(turnId) || !turns.has(turnId));
    for (const [, { feedbackId, before }] of over) {
      await move(feedbackId, "working", before).catch((error: unknown) => {
        if (!itemGone(error)) onError(error);
      });
    }
    if (over.length > 0) await records.forget(over.map(([turnId]) => turnId));
  }

  return {
    async beforeSend(turnId) {
      await tail;
      return turns.get(turnId)?.before;
    },
    onTurnUndone(thread, data, result) {
      const feedbackId = linkedFeedbackId(thread);
      const before = feedbackStatusSchema.safeParse(data);
      if (feedbackId === null || !before.success) return Promise.resolve();
      // Even an immediate undo follows the answer. Leave a later claim, reopen or archive alone.
      tail = tail.then(async () => {
        const { status } = await feedback.get(feedbackId);
        if (status === "done" || status === "resolved" || status === "needs-info") await move(feedbackId, status, before.data);
        const text = result.skipped.length ? "Turn undone. Files edited since were left alone." : "Turn undone.";
        updated(await feedback.reply(feedbackId, { author: { kind: "agent", name: "Iterbar" }, text }));
      }).catch((error: unknown) => {
        if (!itemGone(error)) onError(error);
      });
      return tail;
    },
    restore(interrupted) {
      // In line with the events: a turn that starts meanwhile is known before the remembered ones are looked at.
      const done = tail.then(() => restore(interrupted)).catch(onError);
      tail = done;
      return done;
    },
    observe(event) {
      if (event.type !== "turn.updated") return;
      const { turn } = event;
      // One at a time and in order: a turn's end is applied after its start.
      tail = tail.then(() => apply(turn)).catch((error: unknown) => {
        turns.delete(turn.turnId);
        // The item was deleted while the agent worked: there is nothing left to keep in step.
        if (!itemGone(error)) onError(error);
      });
    },
    settled: () => tail,
  };
}

/** What a test replaces: the agent CLIs, the command line agents run as the MCP server, and where homes are kept. */
export interface AgentOptions {
  readonly adapters?: IterationServiceOptions["adapters"];
  /**
   * The user's list of further adapters; `null` loads none. Defaults to `~/.config/devroll/adapters.json`, and to
   * none when `adapters` is given.
   */
  readonly adaptersFile?: string | null;
  readonly cliFile?: string;
  readonly codexExecutable?: string;
  readonly iteration?: Partial<IterationServiceOptions>;
}

export interface DaemonAgent {
  readonly iteration: IterationService;
  readonly hub: SharedEventHub<IterationEvent>;
  readonly bridge: FeedbackBridge;
  /** Deletes the conversations started from feedback items that were deleted, stopping their turns and sessions. */
  forget(feedbackIds: readonly string[]): Promise<void>;
  close(): Promise<void>;
}

async function defaultAdapters(): Promise<IterationServiceOptions["adapters"]> {
  const [{ claudeCode }, { codex }] = await Promise.all([import("@devroll/harness/claude-code"), import("@devroll/harness/codex")]);
  return { "claude-code": claudeCode, codex };
}

export interface CreateDaemonAgentInput extends Omit<FeedbackBridgeOptions, "threads" | "feedback" | "records"> {
  readonly store: FeedbackStore;
}

/**
 * The built-in agent of an Iterbar daemon: the shared iteration service on the project, with Iterbar's MCP server,
 * its own event stream on {@link AGENT_EVENTS_PATH} (same subprotocol and token as `/events`), and the bridge that
 * keeps feedback items in step with the turns started from them.
 */
export async function createDaemonAgent(input: CreateDaemonAgentInput, options: AgentOptions = {}): Promise<DaemonAgent> {
  const { store } = input;
  const cliFile = options.cliFile ?? ownCliFile;
  const hub = createEventHub<IterationEvent>({
    protocol: WEBSOCKET_SUBPROTOCOL, tokenProtocolPrefix: WEBSOCKET_TOKEN_PROTOCOL_PREFIX, path: AGENT_EVENTS_PATH,
  });
  const adapters = await daemonAdapters({ given: options.adapters, builtIn: defaultAdapters, file: options.adaptersFile });
  // For agents that read MCP servers from their home (Codex). The registration names no project: the server works
  // on the directory the agent is started in, the thread's project.
  const registration = homeMcpRegistration({
    name: MCP_SERVER_NAME, command: [process.execPath, cliFile, "mcp"], adapters, executables: { codex: options.codexExecutable },
  });
  const bridge: { current?: FeedbackBridge } = {};
  const turnHooks: Pick<FeedbackBridge, "beforeSend" | "onTurnUndone"> = {
    beforeSend: (turnId) => bridge.current!.beforeSend(turnId),
    onTurnUndone: (thread, data, result) => bridge.current!.onTurnUndone(thread, data, result),
  };
  const iteration = createIterationService({
    dataDirectory: store.paths.directory,
    projectRoot: store.paths.projectRoot,
    publish: (event) => {
      hub.publish(event);
      bridge.current?.observe(event);
    },
    adapters,
    mcpServers: () => ({ [MCP_SERVER_NAME]: mcpServerCommand(cliFile, store.paths.projectRoot) }),
    registerMcpInHome: registration.registerMcpInHome,
    isMcpRegistered: registration.isMcpRegistered,
    systemPrompt: agentSystemPrompt,
    ...turnHooks,
    autoApprove: ownToolAllowed,
    prefix: AGENT_PREFIX,
    onError: input.onError,
    checkpointRefPrefix: CHECKPOINT_REF_PREFIX,
    maxSessions: MAX_AGENT_SESSIONS,
    ...options.iteration,
  });
  const feedbackBridge = createFeedbackBridge({
    ...input, feedback: store, threads: iteration.store, agentName: (agent) => factsOf(adapters, agent)?.description.displayName ?? null,
    records: createTurnRecords(join(store.paths.directory, AGENT_TURNS_FILE), store.paths.tmpDirectory),
  });
  bridge.current = feedbackBridge;
  // Before the daemon serves: an item whose turn the last daemon was cut off in would read `working` for good.
  await feedbackBridge.restore(await iteration.interrupted());
  return {
    iteration,
    hub,
    bridge: feedbackBridge,
    async forget(feedbackIds) {
      const gone = new Set(feedbackIds);
      await iteration.removeThreads((thread) => gone.has(linkedFeedbackId(thread) ?? ""));
    },
    async close() {
      await iteration.close();
      await bridge.current?.settled();
      await hub.close();
    },
  };
}
