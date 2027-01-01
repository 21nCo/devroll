import { isAbsolute, relative } from "node:path";
import type {
  AgentAdapter, AgentEvent, AgentSession, AgentUsage, AgentUserMessage, ApprovalDecision, McpServerSpec,
} from "@devroll/harness";
import type { AgentChoice, AgentKind, IterationEvent, Message, PermissionPreset, Thread, ThreadMarker, TurnState } from "../protocol.js";
import type { Checkpoints, ReportedFile } from "./checkpoints.js";
import { adapterMissing, factsOf } from "./describe.js";
import { errorMessage, iterationError } from "./errors.js";
import type { AgentHarness } from "./harness.js";
import type { AgentHomeRegistry } from "./homes.js";
import type { ThreadStore } from "./store.js";
import { addTurnUsage, changedPaths, compactedEvent, contextSize, editedPaths, isCompactionNotice, turnUsage, withContext, withModel } from "./usage.js";

/** Longest message text the protocol stores. */
const MAX_MESSAGE_CHARACTERS = 20_000;
const MAX_SUMMARY_CHARACTERS = 500;
/** Longest request for the owner's approval that is shown. A longer one is refused. */
const MAX_APPROVAL_CHARACTERS = 20_000;
/** Characters that do not show, look like a plain space, or change the order of the text around them. */
const UNSEEN = /(?![\t\n ])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu;
/** Most tool calls kept in a turn's live state; the oldest are dropped first. */
const MAX_LISTED_TOOLS = 200;
const SWEEP_INTERVAL_MS = 30_000;
/** The tool with which Claude Code asks to leave plan mode, its read-only preset. */
const PLAN_EXIT_TOOL = "ExitPlanMode";
/** Most lines between the messages a thread keeps; the oldest are dropped first. */
const MAX_MARKERS = 100;
/** Most changed files a thread remembers; the oldest are dropped first. */
const MAX_CHANGED_FILES = 40;
/** How long to wait before each further try at writing a turn's end into its thread. */
const DEFAULT_SAVE_RETRY_DELAYS_MS: readonly number[] = [250, 1000, 4000];
/** How long to wait between tries at writing that a turn is over, once its end could not be written. */
const DEFAULT_SETTLE_RETRY_MS = 30_000;

/** The line a thread gets in place of the end of a turn that could not be written into it. */
const UNSAVED_END_NOTE = "This turn ended, but its end could not be saved here, so the agent's answer is not in this thread. "
  + "What the agent changed is still in the project folder, and this turn cannot be undone.";

/** Resolves true when `work` settles within `ms`; false leaves it running. */
async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The thread with one more line between its messages. */
export function withMarker(thread: Thread, marker: ThreadMarker): Thread {
  return { ...thread, markers: [...(thread.markers ?? []), marker].slice(-MAX_MARKERS), updatedAt: marker.createdAt };
}

export interface TurnManagerOptions {
  readonly projectRoot: string;
  readonly adapters: Readonly<Record<string, AgentAdapter>>;
  readonly harness: () => Promise<AgentHarness>;
  readonly store: ThreadStore;
  readonly homes: AgentHomeRegistry;
  readonly checkpoints: Checkpoints;
  readonly publish: (event: IterationEvent) => void;
  /** Called with every thread the manager has changed, as stored. */
  readonly announce: (thread: Thread) => void;
  /** The thread as clients see it, for the product callbacks. */
  readonly present: (thread: Thread) => Thread;
  readonly mcpServers?: ((thread: Thread) => Record<string, McpServerSpec>) | undefined;
  readonly systemPrompt?: ((thread: Thread) => string) | undefined;
  /** Wait for the product's turn-start work and capture its state for undo. */
  readonly beforeSend?: (turnId: string) => Promise<string | undefined>;
  /**
   * True for a tool the agent may use without asking the owner, such as the product's own tools. Asked with the
   * thread's permission preset, so a read-only thread can be given only the tools that read.
   */
  readonly autoApprove?: ((toolName: string, permission: PermissionPreset) => boolean) | undefined;
  readonly onError: (error: unknown) => void;
  readonly maxSessions: number;
  readonly now: () => Date;
  readonly idGenerator: () => string;
  /** A session with no turn for this long is closed; its thread resumes it later by token. */
  readonly sessionIdleMs: number;
  /** How long a cancelled turn gets to end before its whole session is stopped. */
  readonly cancelConfirmMs: number;
  /** Text deltas of one turn are sent at most once per this interval. */
  readonly deltaIntervalMs: number;
  /** The waits before each further try at writing a turn's end into its thread. Defaults to three over five seconds. */
  readonly saveRetryDelaysMs?: readonly number[] | undefined;
  /**
   * How long to wait between tries at writing that a turn is over, after every try at writing its end failed.
   * Defaults to thirty seconds.
   */
  readonly settleRetryMs?: number | undefined;
}

/** A turn from the moment its message is accepted until its last event is recorded. */
export interface RunningTurn {
  readonly threadId: string;
  readonly turnId: string;
}

export interface TurnManager {
  turns(): TurnState[];
  turn(threadId: string): TurnState | null;
  isRunning(threadId: string): boolean;
  /**
   * The thread as it stands, where its file may not say so yet: a turn whose end could not be written is over all
   * the same, so its thread is no longer at work and offers no turn to undo. Any other thread is returned as it is.
   */
  settled(thread: Thread): Thread;
  /**
   * Takes the thread's turn slot, or answers `turn_running` or `session_limit`. Nothing is awaited, so a caller
   * that holds the thread's store lock cannot race another message.
   */
  reserve(thread: Thread): RunningTurn;
  /** Gives back a slot whose message was never stored. */
  abandon(turn: RunningTurn): void;
  /**
   * Takes the checkpoint, starts or resumes the session and hands it the message. Resolves once the agent has the
   * message or the turn has failed; a failure is recorded on the turn and in the thread, never thrown. `given` are
   * the ids of the user's messages the agent has with it: they get their time of reading.
   */
  launch(turn: RunningTurn, thread: Thread, message: AgentUserMessage, given?: ReadonlySet<string>): Promise<TurnState>;
  /** Stops the running turn and resolves once it is over. */
  cancel(threadId: string): Promise<TurnState>;
  respond(threadId: string, approvalId: string, decision: ApprovalDecision): Promise<TurnState>;
  /** Stops a thread's idle session. The thread's next turn starts a new one. */
  closeSession(threadId: string): Promise<void>;
  /** Whether a session of this agent keeps its conversation when the model or permission preset changes. */
  presetChangeable(agent: AgentKind): boolean;
  close(): Promise<void>;
}

interface LiveSession {
  readonly threadId: string;
  readonly agent: AgentKind;
  readonly session: AgentSession;
  turn: ActiveTurn | null;
  lastUsedAt: number;
  /** The CLI reported its session, so its conversation can be resumed. */
  started: boolean;
  ended: boolean;
  /** The manager closed it on purpose; what it reports from then on is not recorded. */
  detached: boolean;
  /** The cost the CLI process last reported, for a CLI whose cost adds up while it lives. */
  processCostUsd: number | null;
  pump: Promise<void>;
}

interface ActiveTurn extends RunningTurn {
  readonly agent: AgentKind;
  readonly permission: PermissionPreset;
  state: TurnState;
  checkpointed: boolean;
  undoData?: string;
  /** Requests for the owner's approval that wait for an answer, oldest first. */
  readonly approvals: NonNullable<TurnState["approval"]>[];
  /** Warnings of the agent's program during the turn. */
  readonly warnings: string[];
  /**
   * The turns that ran while this one did, by turn id; true for one that was running already when this one
   * started. What changed while two turns could write is not surely either's.
   */
  readonly overlaps: Map<string, boolean>;
  /** The files the agent's edit tools reported, by path, as they looked at each report. */
  readonly reported: Map<string, ReportedFile>;
  /** The files that edit tools at work name, by call id. */
  readonly edits: Map<string, readonly string[]>;
  /** The files that edit tools asked to change, by approval id. */
  readonly asked: Map<string, readonly string[]>;
  /** Settles once every look taken at a reported file so far is noted, in the order they were taken. */
  looks: Promise<void>;
  /** The agent is about to be started, or was: from here the turn may write files. */
  launched: boolean;
  /** Messages the agent completed that could not be written into the thread yet, oldest first. */
  unsaved: string[];
  cancelRequested: boolean;
  finished: boolean;
  live: LiveSession | null;
  pendingDelta: string;
  deltaTimer: NodeJS.Timeout | undefined;
  lastDeltaAt: number;
  readonly done: Promise<void>;
  readonly resolveDone: () => void;
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/**
 * All of what a tool asks to do, for the owner to decide on: the argument its summary shows, in full, then the others.
 * The words the model adds to describe a shell command are left out, since they are not what runs.
 */
function approvalText(toolName: string, summary: string, input: unknown): string {
  const entries = typeof input === "object" && input !== null ? Object.entries(input) : [];
  const start = summary.replace(/…$/, "");
  const main = entries.find(([, value]) => typeof value === "string" && start !== "" && value.trim().startsWith(start));
  // Without such an argument, a summary that is not itself the arguments says something of its own.
  const lead = main ? String(main[1]) : entries.length > 0 && /^[{[]/.test(summary) ? null : summary;
  const others = entries.filter((entry) => entry !== main && !(toolName === "Bash" && main?.[0] === "command" && entry[0] === "description"));
  return [...(lead === null ? [] : [lead]), ...others.map(([name, value]) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`)]
    .join("\n").replace(UNSEEN, (character) => {
      const code = character.codePointAt(0)!.toString(16);
      return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
    });
}

export function createTurnManager(options: TurnManagerOptions): TurnManager {
  const { store, publish, onError } = options;
  const running = new Map<string, ActiveTurn>();
  const sessions = new Map<string, LiveSession>();
  /** By thread id, the turn whose end could not be written: the thread's file still says the turn is at work. */
  const unrecorded = new Map<string, string>();
  const settleTimers = new Set<NodeJS.Timeout>();
  let closed = false;

  const snapshot = (turn: ActiveTurn): TurnState => structuredClone(turn.state);
  const publishTurn = (turn: ActiveTurn) => publish({ type: "turn.updated", turn: snapshot(turn) });

  function flushDelta(turn: ActiveTurn): void {
    clearTimeout(turn.deltaTimer);
    turn.deltaTimer = undefined;
    if (turn.pendingDelta === "") return;
    const text = turn.pendingDelta;
    turn.pendingDelta = "";
    turn.lastDeltaAt = performance.now();
    publish({ type: "turn.delta", threadId: turn.threadId, turnId: turn.turnId, text });
  }

  function addDelta(turn: ActiveTurn, text: string): void {
    turn.state.draftText += text;
    turn.pendingDelta += text;
    if (turn.deltaTimer) return;
    const wait = options.deltaIntervalMs - (performance.now() - turn.lastDeltaAt);
    if (wait <= 0) flushDelta(turn);
    else turn.deltaTimer = setTimeout(() => flushDelta(turn), wait);
  }

  function agentMessage(turn: ActiveTurn, text: string): Message {
    return {
      id: options.idGenerator(),
      author: { kind: "agent", name: turn.agent },
      text: clip(text, MAX_MESSAGE_CHARACTERS),
      createdAt: options.now().toISOString(),
      context: null,
      attachments: [],
      turnId: turn.turnId,
    };
  }

  /**
   * Changes the turn's thread and tells the clients. False when the thread could not be written; a thread that is
   * gone is not an error for the turn, and counts as done.
   */
  async function updateThread(threadId: string, change: (thread: Thread) => Thread): Promise<boolean> {
    try {
      options.announce(await store.update(threadId, change));
      return true;
    } catch (error) {
      onError(error);
      return (error as { code?: unknown } | null)?.code === "thread_not_found";
    }
  }

  /** The start of a turn's draft that is messages it could not store: clients go on showing them. */
  const heldText = (turn: ActiveTurn): string => turn.unsaved.map((text) => `${text}\n\n`).join("");

  /** Shows the oldest request that still waits, or none. */
  function showApproval(turn: ActiveTurn): void {
    const next = turn.approvals[0] ?? null;
    if (turn.state.approval?.approvalId === next?.approvalId) return;
    turn.state.approval = next;
    turn.state.status = next === null ? "running" : "awaiting-approval";
    publishTurn(turn);
  }

  function settleApproval(turn: ActiveTurn, approvalId: string): void {
    const at = turn.approvals.findIndex((approval) => approval.approvalId === approvalId);
    if (at === -1) return;
    turn.approvals.splice(at, 1);
    showApproval(turn);
  }

  /**
   * Writes a message the agent completed into the thread, after any that could not be written before. When the
   * thread cannot be written the text is kept, shown as the turn's draft, and tried again with the next message
   * and when the turn ends.
   */
  async function appendMessage(turn: ActiveTurn, text: string): Promise<void> {
    const texts = [...turn.unsaved, text].filter((each) => each.trim() !== "");
    const messages = texts.map((each) => agentMessage(turn, each));
    const at = messages.at(-1)?.createdAt;
    const saved = at === undefined
      || await updateThread(turn.threadId, (thread) => ({ ...thread, messages: [...thread.messages, ...messages], updatedAt: at }));
    turn.unsaved = saved ? [] : texts;
    turn.state.draftText = heldText(turn);
  }

  const settled = (thread: Thread): Thread => (thread.activeTurnId && unrecorded.get(thread.id) === thread.activeTurnId
    ? { ...thread, status: thread.status === "working" ? "open" : thread.status, activeTurnId: null, lastTurnId: null }
    : thread);

  /**
   * Writes into a thread that a turn is over whose end could not be written: that and a line that says so, not
   * what the agent answered, which only the clients that saw the turn still have. True when nothing is left to
   * write: the thread says so now, has started another turn since, or is gone.
   */
  async function settleUnrecorded(threadId: string, turnId: string): Promise<boolean> {
    let changed = false;
    try {
      const thread = await store.update(threadId, (current) => {
        changed = current.activeTurnId === turnId;
        if (!changed) return current;
        const at = options.now().toISOString();
        const note: Message = {
          id: options.idGenerator(), author: { kind: "agent", name: null }, text: UNSAVED_END_NOTE, createdAt: at, context: null, attachments: [], turnId: null,
        };
        return {
          ...current, status: current.status === "working" ? "open" : current.status, activeTurnId: null, lastTurnId: null,
          messages: [...current.messages, note], updatedAt: at,
        };
      });
      if (unrecorded.get(threadId) === turnId) unrecorded.delete(threadId);
      if (changed) options.announce(thread);
      return true;
    } catch (error) {
      // Why the thread cannot be written was reported when the turn ended; it is not reported again with every try.
      if ((error as { code?: unknown } | null)?.code !== "thread_not_found") return false;
      if (unrecorded.get(threadId) === turnId) unrecorded.delete(threadId);
      return true;
    }
  }

  /** Tries again after a while, and for as long as the manager is open, to write that a turn is over. */
  function settleLater(threadId: string, turnId: string): void {
    const timer = setTimeout(() => {
      settleTimers.delete(timer);
      if (closed || unrecorded.get(threadId) !== turnId) return;
      void settleUnrecorded(threadId, turnId).then((done) => {
        if (!done && !closed) settleLater(threadId, turnId);
      });
    }, options.settleRetryMs ?? DEFAULT_SETTLE_RETRY_MS);
    timer.unref();
    settleTimers.add(timer);
  }

  /**
   * Looks at the files of an edit tool: when it starts (`before`), when it is allowed to go on (`allowed`) and when
   * it is done (`after`). A file that is not as the tool before left it may have been changed by somebody else. With
   * two calls at work on one file it may be the other call's writing; that cannot be told apart, so undo asks then too.
   */
  function lookAt(turn: ActiveTurn, files: readonly string[], moment: "before" | "allowed" | "after"): void {
    const looks = files.map((file) => options.checkpoints.look(file).catch(() => null));
    turn.looks = turn.looks.then(async () => {
      for (const seen of looks) {
        const now = await seen;
        if (!now) continue;
        const known = turn.reported.get(now.path);
        if (!known) turn.reported.set(now.path, { path: now.path, first: now.object, last: now.object, written: moment === "after", steady: moment !== "after" });
        else if (moment === "after") Object.assign(known, { last: now.object, written: true });
        else if (now.object !== known.last) known.steady = false;
      }
    });
  }

  /** Follows the agent's edit tools. Called as soon as an event arrives, before the tool it announces has written. */
  function watchEdits(turn: ActiveTurn, event: AgentEvent): void {
    if (!turn.checkpointed || turn.finished) return;
    if (event.type === "tool.started") {
      const files = editedPaths(event);
      if (files.length === 0) return;
      lookAt(turn, files, "before");
      turn.edits.set(event.toolCallId, files);
    } else if (event.type === "tool.completed") {
      const files = turn.edits.get(event.toolCallId);
      turn.edits.delete(event.toolCallId);
      if (files && event.ok) lookAt(turn, files, "after");
    }
  }

  const neverBegan = (turn: ActiveTurn): boolean => !turn.live?.started && (turn.state.status === "failed" || turn.state.status === "cancelled");

  /** Ends a turn once: records what is left of it in the thread, frees its slot and tells the clients. */
  async function finish(turn: ActiveTurn, status: "completed" | "cancelled" | "failed", notice: string | null, usage: AgentUsage | null = null): Promise<void> {
    if (turn.finished) return;
    turn.finished = true;
    flushDelta(turn);
    // Text the agent had begun when the turn stopped is kept as a message of its own, after any not stored yet.
    const begun = turn.state.draftText.slice(heldText(turn).length);
    const texts = [...turn.unsaved, begun, notice ?? ""].filter((text) => text.trim() !== "");
    turn.state = { ...turn.state, status, approval: null, draftText: "" };
    if (turn.live) {
      turn.live.turn = null;
      turn.live.lastUsedAt = performance.now();
    }
    const messages = texts.map((text) => agentMessage(turn, text));
    const overlapping = [...turn.overlaps].map(([turnId, startedFirst]) => ({ turnId, startedFirst }));
    let changed = false;
    await turn.looks;
    if (turn.checkpointed && !await options.checkpoints.finish(turn.turnId, overlapping, (value) => { changed = value; }, [...turn.reported.values()]).catch(() => false)) {
      // Without a record of how the turn left the files, an undo could not tell its changes from anybody else's.
      turn.checkpointed = false;
      await options.checkpoints.drop(turn.turnId).catch(onError);
    }
    const { live } = turn;
    const files = changedPaths(turn.state.tools).map((path) => {
      const inside = isAbsolute(path) ? relative(options.projectRoot, path) : path;
      return inside === "" || inside.startsWith("..") || isAbsolute(inside) ? path : inside;
    });
    const record = () => updateThread(turn.threadId, (thread) => {
      const at = options.now().toISOString();
      const reporting = factsOf(options.adapters, turn.agent)?.usage;
      const used = usage && reporting ? turnUsage(reporting, usage, thread.usageBaseline ?? null, live?.processCostUsd ?? null) : null;
      if (used && live) live.processCostUsd = used.processCostUsd;
      const session = addTurnUsage(thread.session, used?.figures ?? null, at, usage ? contextSize(usage) : null);
      return {
        ...thread,
        messages: [...thread.messages, ...messages],
        status: thread.status === "working" ? "open" : thread.status,
        // Only a turn with a checkpoint can be undone.
        lastTurnId: turn.checkpointed ? turn.turnId : null,
        lastTurnChanged: turn.checkpointed && changed,
        lastTurnUndoData: turn.checkpointed && changed ? turn.undoData : undefined,
        activeTurnId: null,
        // An agent that never began its conversation has nothing to go on with: the next try gets the thread as text.
        ...(neverBegan(turn) && !thread.resumeToken ? { handoffPending: true } : {}),
        ...(session ? { session } : {}),
        ...(used?.baseline ? { usageBaseline: used.baseline } : {}),
        ...(files.length > 0 ? { changedFiles: [...new Set([...(thread.changedFiles ?? []), ...files])].slice(-MAX_CHANGED_FILES) } : {}),
        updatedAt: at,
      };
    });
    let recorded = await record();
    for (const wait of options.saveRetryDelaysMs ?? DEFAULT_SAVE_RETRY_DELAYS_MS) {
      if (recorded) break;
      await new Promise((resolve) => { setTimeout(resolve, wait); });
      recorded = await record();
    }
    if (!recorded) {
      // The thread has neither the answer nor the turn's end: clients are not told it went well, and keep the text.
      turn.state = { ...turn.state, status: "failed", draftText: texts.join("\n\n") };
      if (turn.checkpointed) await options.checkpoints.drop(turn.turnId).catch(onError);
      // Its file still says the thread is at work. From here it is shown as it stands, and written so when it can be.
      unrecorded.set(turn.threadId, turn.turnId);
    }
    if (running.get(turn.threadId) === turn) running.delete(turn.threadId);
    publishTurn(turn);
    if (!recorded) {
      const stored = await store.get(turn.threadId).catch(() => null);
      if (stored) options.announce(stored);
      if (!closed) settleLater(turn.threadId, turn.turnId);
    }
    turn.resolveDone();
  }

  /**
   * Leaves a line in the conversation where the agent's memory of what came before turned into a summary.
   * `postTokens` is the conversation's size after it, when the CLI said; the size from before is stale either way.
   */
  async function markCompacted(threadId: string, postTokens: number | null): Promise<void> {
    await updateThread(threadId, (thread) => {
      const afterMessageId = thread.messages.at(-1)?.id ?? null;
      const newest = thread.markers?.at(-1);
      const session = thread.session ? withContext(thread.session, { contextTokens: postTokens, contextWindow: thread.session.contextWindow ?? null }) : null;
      const sized = session && session !== thread.session ? { ...thread, session } : thread;
      if (newest?.kind === "compacted" && newest.afterMessageId === afterMessageId) return sized;
      return withMarker(sized, { id: options.idGenerator(), kind: "compacted", text: "Context compacted", createdAt: options.now().toISOString(), afterMessageId });
    });
  }

  async function handle(live: LiveSession, event: AgentEvent): Promise<void> {
    if (event.type === "session.started") {
      live.started = true;
      if (live.detached) return;
      // Stored at once, so the conversation can be resumed even if this session dies mid-turn.
      await store.update(live.threadId, (thread) => {
        const session = withModel(thread.session, event.model, options.now().toISOString());
        return thread.resumeToken === event.resumeToken && session === (thread.session ?? null)
          ? thread
          : { ...thread, resumeToken: event.resumeToken, ...(session ? { session } : {}) };
      });
      return;
    }
    const compacted = compactedEvent(event);
    if (compacted) {
      // A CLI may compact between turns, so this needs no running turn.
      if (!live.detached) await markCompacted(live.threadId, compacted.postTokens);
      return;
    }
    const turn = live.turn;
    if (!turn || turn.finished) return;
    switch (event.type) {
      case "message.delta":
        addDelta(turn, event.text);
        return;
      case "message.completed":
        flushDelta(turn);
        await appendMessage(turn, event.text);
        publishTurn(turn);
        return;
      case "tool.started":
        turn.state.tools = [
          ...turn.state.tools.slice(-(MAX_LISTED_TOOLS - 1)),
          { toolCallId: event.toolCallId, name: clip(event.name, MAX_SUMMARY_CHARACTERS), summary: clip(event.summary, MAX_SUMMARY_CHARACTERS), ok: null },
        ];
        publishTurn(turn);
        return;
      case "tool.completed":
        turn.state.tools = turn.state.tools.map((tool) => (tool.toolCallId === event.toolCallId
          // The line stays what the tool was asked to do; a failure says why.
          ? { ...tool, ok: event.ok, summary: event.ok || event.summary === "" ? tool.summary : clip(event.summary, MAX_SUMMARY_CHARACTERS) }
          : tool));
        publishTurn(turn);
        return;
      case "approval.requested": {
        if (turn.permission === "read-only" && event.toolName === PLAN_EXIT_TOOL) {
          // A read-only thread stays read-only: the request to leave plan mode is not the owner's to weigh.
          await live.session.respond(event.approvalId, { behavior: "deny", message: "This thread is read-only." });
          return;
        }
        if (options.autoApprove?.(event.toolName, turn.permission) === true) {
          await live.session.respond(event.approvalId, { behavior: "allow" });
          return;
        }
        const text = approvalText(event.toolName, event.summary, event.input);
        if (text.length > MAX_APPROVAL_CHARACTERS) {
          await live.session.respond(event.approvalId, { behavior: "deny", message: "This request is too long to show the user all of it. Ask again in shorter steps." });
          return;
        }
        turn.asked.set(event.approvalId, editedPaths({ name: event.toolName, summary: event.summary }));
        // An agent can ask for several tools at once. Each request waits its turn; the owner sees the oldest.
        turn.approvals.push({ approvalId: event.approvalId, toolName: clip(event.toolName, MAX_SUMMARY_CHARACTERS), summary: text });
        showApproval(turn);
        return;
      }
      case "approval.resolved":
        settleApproval(turn, event.approvalId);
        return;
      case "notice":
        if (isCompactionNotice(event)) {
          await markCompacted(turn.threadId, null);
          return;
        }
        // What the agent's program warns about (its own settings, mostly) is not part of the conversation. It is
        // shown only when the turn then fails, where it is likely the reason.
        if (event.level === "warning" && turn.warnings.length < 5) turn.warnings.push(event.text);
        return;
      case "turn.completed":
        await finish(turn, event.status, event.status === "failed" ? [`The turn failed${event.error ? `: ${event.error}` : "."}`, ...turn.warnings].join("\n\n") : null, event.usage);
        return;
      default:
        return;
    }
  }

  /** Reads a session's events in order until it ends, then settles whatever turn it leaves behind. */
  async function pump(live: LiveSession): Promise<void> {
    let end: { reason: "closed" | "cancelled" | "crashed"; error: string | null } = { reason: "closed", error: null };
    // Events are read as they come, so that a file is looked at in time, and handled one after the other.
    let handled = Promise.resolve();
    try {
      for await (const event of live.session.events) {
        if (event.type === "session.ended") {
          end = event;
          break;
        }
        if (live.turn) watchEdits(live.turn, event);
        // A tool is shown at work, or done, once its files were looked at.
        const looks = live.turn?.looks;
        handled = handled.then(() => looks).then(() => handle(live, event)).catch(onError);
      }
    } catch (error) {
      end = { reason: "crashed", error: errorMessage(error) };
    }
    await handled;
    live.ended = true;
    const current = sessions.get(live.threadId) === live;
    if (current) sessions.delete(live.threadId);
    const turn = live.turn;
    if (turn && !turn.finished) {
      if (turn.cancelRequested) await finish(turn, "cancelled", null);
      else await finish(turn, "failed", `The ${live.agent} session ended before the turn finished${end.error ? `: ${end.error}` : "."}`);
    }
    // A session that died before it reported itself may have choked on the token it was resumed with, or never read
    // what it was sent. The next one starts without the conversation, so it is given the thread as text.
    if (current && end.reason === "crashed" && !live.started) {
      await store.update(live.threadId, (thread) => ({ ...thread, resumeToken: null, usageBaseline: null, handoffPending: thread.messages.length > 0 })).catch(onError);
    }
  }

  async function closeSession(threadId: string): Promise<void> {
    const live = sessions.get(threadId);
    if (!live) return;
    sessions.delete(threadId);
    live.detached = true;
    await live.session.close().catch(onError);
  }

  /** The directory of the home a choice names; `null` is the CLI's default home. */
  async function homeDirectory(choice: AgentChoice): Promise<string | null> {
    if (choice.homeId === null) return null;
    const home = await options.homes.find(choice.homeId);
    if (!home || home.agent !== choice.agent) throw new Error("The agent home chosen for this thread is no longer there");
    return home.directory;
  }

  async function startSession(thread: Thread, choice: AgentChoice): Promise<LiveSession> {
    const adapter = Object.hasOwn(options.adapters, choice.agent) ? options.adapters[choice.agent] : undefined;
    if (!adapter) throw new Error(adapterMissing(choice.agent));
    const home = await homeDirectory(choice);
    if (sessions.size >= options.maxSessions) {
      // Every slot may be held by a session that is only waiting: the one idle longest gives way.
      const idle = [...sessions.values()].filter((live) => live.turn === null).sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0];
      if (idle) await closeSession(idle.threadId);
    }
    const shown = options.present(thread);
    const harness = await options.harness();
    const session = harness.createAgentSession({
      adapter,
      cwd: options.projectRoot,
      home,
      model: choice.model,
      permission: choice.permission,
      resumeToken: thread.resumeToken ?? null,
      ...(adapter.capabilities.sessionMcpServers && options.mcpServers ? { mcpServers: options.mcpServers(shown) } : {}),
      ...(options.systemPrompt ? { appendSystemPrompt: options.systemPrompt(shown) } : {}),
    });
    const live: LiveSession = {
      threadId: thread.id, agent: choice.agent, session, turn: null, lastUsedAt: performance.now(),
      started: false, ended: false, detached: false, processCostUsd: null, pump: Promise.resolve(),
    };
    sessions.set(thread.id, live);
    live.pump = pump(live);
    return live;
  }

  const sweep = setInterval(() => {
    const now = performance.now();
    for (const live of sessions.values()) {
      if (live.turn === null && now - live.lastUsedAt >= options.sessionIdleMs) void closeSession(live.threadId);
    }
  }, Math.max(1, Math.min(SWEEP_INTERVAL_MS, options.sessionIdleMs)));
  sweep.unref();

  const active = (turn: RunningTurn): ActiveTurn | null => {
    const found = running.get(turn.threadId);
    return found && found.turnId === turn.turnId ? found : null;
  };

  return {
    turns: () => [...running.values()].map(snapshot),
    turn: (threadId) => {
      const turn = running.get(threadId);
      return turn ? snapshot(turn) : null;
    },
    isRunning: (threadId) => running.has(threadId),
    settled,
    presetChangeable: (agent) => (Object.hasOwn(options.adapters, agent) ? options.adapters[agent]?.capabilities.presetChangeable : undefined) ?? false,
    closeSession,

    reserve(thread) {
      if (closed) throw iterationError("agent_unavailable", "The daemon is shutting down");
      if (!thread.agent) throw iterationError("agent_not_set", "Choose an agent for this thread first");
      if (running.has(thread.id)) throw iterationError("turn_running", "The agent is still working on this thread");
      if (running.size >= options.maxSessions) {
        throw iterationError("session_limit", `At most ${options.maxSessions} agent turns can run at once in this project`);
      }
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => { resolveDone = resolve; });
      const turnId = options.idGenerator();
      const turn: ActiveTurn = {
        threadId: thread.id, turnId, agent: thread.agent.agent, permission: thread.agent.permission,
        state: { threadId: thread.id, turnId, status: "running", draftText: "", tools: [], approval: null, startedAt: options.now().toISOString() },
        checkpointed: false, approvals: [], warnings: [], overlaps: new Map(), reported: new Map(), edits: new Map(), asked: new Map(), looks: Promise.resolve(), launched: false, unsaved: [],
        cancelRequested: false, finished: false, live: null,
        pendingDelta: "", deltaTimer: undefined, lastDeltaAt: 0, done, resolveDone,
      };
      running.set(thread.id, turn);
      return turn;
    },

    abandon(reserved) {
      const turn = active(reserved);
      if (!turn) return;
      turn.finished = true;
      running.delete(turn.threadId);
      turn.resolveDone();
    },

    async launch(reserved, thread, message, given = new Set()) {
      const turn = active(reserved);
      if (!turn || !thread.agent) throw new Error("The turn was not reserved");
      publishTurn(turn);
      try {
        // Turns that are at work already may write while this one does, and this one while they do.
        for (const other of running.values()) {
          if (other === turn || !other.launched || other.finished) continue;
          turn.overlaps.set(other.turnId, true);
          other.overlaps.set(turn.turnId, false);
        }
        turn.launched = true;
        turn.checkpointed = await options.checkpoints.take(turn.turnId);
        turn.undoData = await options.beforeSend?.(turn.turnId);
        if (turn.cancelRequested) throw new Error("The turn was cancelled");
        let live = sessions.get(thread.id);
        if (!live || live.ended) live = await startSession(thread, thread.agent);
        live.turn = turn;
        turn.live = live;
        if (turn.cancelRequested) throw new Error("The turn was cancelled");
        await live.session.send(message);
        const readAt = options.now().toISOString();
        const readBy = factsOf(options.adapters, thread.agent.agent)?.description.displayName ?? thread.agent.agent;
        await store.update(thread.id, (current) => ({
          ...current,
          // The agent has the thread so far with this message; it is not sent again.
          ...(thread.handoffPending && !neverBegan(turn) ? { handoffPending: false } : {}),
          // So nobody else is handed what this agent was given.
          messages: current.messages.map((message) => (given.has(message.id) && !message.readAt ? { ...message, readAt, readBy } : message)),
        })).catch(onError);
      } catch (error) {
        await finish(turn, turn.cancelRequested ? "cancelled" : "failed", turn.cancelRequested ? null : `The agent could not be started: ${errorMessage(error)}`);
      }
      return snapshot(turn);
    },

    async cancel(threadId) {
      const turn = running.get(threadId);
      if (!turn) throw iterationError("no_turn_running", "No agent turn is running on this thread");
      turn.cancelRequested = true;
      const { live } = turn;
      if (live) {
        // Not waited for: the time the CLI gets runs from the request, also when its adapter never answers it.
        void Promise.resolve().then(() => live.session.cancelTurn()).catch(onError);
        // A turn whose end is being recorded has stopped, however long the record takes.
        if (!await within(turn.done, options.cancelConfirmMs) && !turn.finished) {
          // The CLI did not confirm: stop its whole process group, then record the turn as cancelled. A stop that
          // does not come back either is waited for no longer than the cancel was.
          if (sessions.get(threadId) === live) sessions.delete(threadId);
          await within(Promise.resolve().then(() => live.session.close()).catch(onError), options.cancelConfirmMs);
          await finish(turn, "cancelled", null);
        }
      }
      // A turn that is still being started sees the request when its session is ready.
      await turn.done;
      return snapshot(turn);
    },

    async respond(threadId, approvalId, decision) {
      const turn = running.get(threadId);
      const live = turn?.live;
      if (!turn || !live || turn.state.approval?.approvalId !== approvalId) {
        throw iterationError("approval_not_found", "This approval is no longer waiting for an answer");
      }
      const asked = turn.asked.get(approvalId) ?? [];
      if (asked.length > 0 && turn.checkpointed && decision.behavior === "allow") {
        // The owner may have edited the file while the request waited.
        lookAt(turn, asked, "allowed");
        await turn.looks;
      }
      try {
        await live.session.respond(approvalId, decision);
      } catch (error) {
        throw iterationError("agent_unavailable", `The agent did not take the answer: ${errorMessage(error)}`);
      }
      if (!turn.finished) settleApproval(turn, approvalId);
      return snapshot(turn);
    },

    async close() {
      closed = true;
      clearInterval(sweep);
      for (const timer of settleTimers) clearTimeout(timer);
      settleTimers.clear();
      for (const turn of running.values()) turn.cancelRequested = true;
      // A session that does not stop, or whose events never end, holds shutdown up no longer than a cancel would be.
      const stop = async (): Promise<void> => {
        const open = [...sessions.values()];
        await within(Promise.all(open.map((live) => Promise.resolve().then(() => live.session.close()).catch(onError))), options.cancelConfirmMs);
        await within(Promise.all(open.map((live) => live.pump)), options.cancelConfirmMs);
      };
      await stop();
      // What such a session leaves open is recorded here; a turn whose end is being written is waited for.
      for (const turn of [...running.values()]) {
        if (turn.live && !turn.finished) await finish(turn, "cancelled", null);
      }
      await Promise.all([...running.values()].map((turn) => turn.done));
      // A turn that was being started may have opened its session meanwhile.
      await stop();
    },
  };
}
