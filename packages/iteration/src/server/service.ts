import { randomUUID } from "node:crypto";
import {
  defineRoutes, mediaType, notFound, sendBytes, sendJson, type LocalDaemonInfo, type LocalRouteContext, type RouteModule,
} from "@devroll/local-daemon";
import type { AgentAdapter, AgentAttachment, McpServerSpec } from "@devroll/harness";
import { z } from "zod";
import {
  addAgentHomeRequestSchema, agentChoiceSchema, approvalResponseSchema, claimRequestSchema, confirmReadRequestSchema, createThreadRequestSchema,
  ITERATION_SCHEMA_VERSION, iterationEndpoints, setDefaultsRequestSchema, setStatusRequestSchema, undoTurnRequestSchema, waitForMessagesRequestSchema,
  type AgentChoice, type AgentHome, type AgentHomeStatus, type IterationDefaults, type IterationEvent, type Message, type PermissionPreset, type Recipient, type Thread,
  type ThreadKind, type TurnState,
} from "../protocol.js";
import type {
  AgentHomeListResponse, AgentHomeRemovedResponse, AgentHomeResponse, DefaultsResponse, MessagePostedResponse, OutsideAgentListResponse,
  ReadConfirmedResponse, ThreadDeletedResponse, ThreadListResponse, ThreadResponse, TurnListResponse, TurnResponse, TurnUndoneResponse,
  WaitForMessagesResponse,
} from "../responses.js";
import { threadSide } from "../side.js";
import { isUnread } from "../unread.js";
import { createCheckpoints, DEFAULT_CHECKPOINT_REF_PREFIX, type CheckpointRestore } from "./checkpoints.js";
import { createDefaultsStore } from "./defaults.js";
import { createDeliveries, type TakenThread } from "./deliveries.js";
import { adapterMissing, factsOf } from "./describe.js";
import { errorMessage, iterationError } from "./errors.js";
import { defaultHarness, type AgentHarness } from "./harness.js";
import { createAgentHomeRegistry, defaultHomeId, defaultHomesFile, isDefaultHomeId } from "./homes.js";
import { readJson, readMessageForm } from "./http.js";
import { createListeners } from "./listeners.js";
import { renderHandoff, renderPrompt, renderWaiting, withHandoff } from "./prompt.js";
import { createThreadStore, type ThreadStore } from "./store.js";
import { createTurnManager, withMarker, type RunningTurn } from "./turns.js";
import { withContext } from "./usage.js";

export const DEFAULT_ITERATION_PREFIX = "/iteration";

export interface IterationServiceOptions {
  /** The product's data folder in the project, such as `<project>/.designplane`. Threads live under it. */
  readonly dataDirectory: string;
  /** The working directory of agent sessions; checkpoints are taken of the Git work tree it is in. */
  readonly projectRoot: string;
  /** Sends an event to the daemon's clients, usually the event hub's `publish`. */
  readonly publish: (event: IterationEvent) => void;
  /**
   * The agents the service can run, by kind: the built-in ones and any the daemon loaded. What clients are told
   * about each (names, commands, models, what a session keeps) is read from the adapter itself.
   */
  readonly adapters: Readonly<Record<string, AgentAdapter>>;
  /** False keeps comment delivery available while turning off embedded agent chat. Defaults to true. */
  readonly agentChat?: boolean;
  /** MCP servers given to each session of an agent that takes them per session (Claude Code). */
  readonly mcpServers?: (thread: Thread) => Record<string, McpServerSpec>;
  /** Registers the product's MCP server in a home of an agent that reads its servers from there (Codex). */
  readonly registerMcpInHome?: (home: AgentHome) => Promise<void>;
  readonly isMcpRegistered?: (home: AgentHome) => Promise<boolean | null>;
  /** Product guidance appended to the agent's system prompt. */
  readonly systemPrompt?: (thread: Thread) => string;
  /** After the first running event, before handing the message to the agent. Returns product state for undo. */
  readonly beforeSend?: (turnId: string) => Promise<string | undefined>;
  /** Called only when the undo consumed the checkpoint, with the product state captured before the turn. */
  readonly onTurnUndone?: (thread: Thread, data: string, result: CheckpointRestore) => Promise<void>;
  /** True for a tool the agent may use without asking the owner: the product's own tools, by permission preset. */
  readonly autoApprove?: (toolName: string, permission: PermissionPreset) => boolean;
  /** Defaults to `~/.config/devroll/agents.json`. */
  readonly homesFile?: string;
  /** Most agent turns running at once, and most agent processes kept open. Defaults to 3. */
  readonly maxSessions?: number;
  /** Where the routes are mounted. Defaults to `/iteration`. */
  readonly prefix?: string;
  /** Checkpoints are the refs `<prefix><turnId>`. Defaults to `refs/devroll/checkpoints/`. */
  readonly checkpointRefPrefix?: string;
  /** A session without a turn for this long is closed and resumed later. Defaults to ten minutes. */
  readonly sessionIdleMs?: number;
  /** How long a cancelled turn gets to stop before its process group is stopped. Defaults to five seconds. */
  readonly cancelConfirmMs?: number;
  /**
   * Gives the built-in agent, with a message for it, the earlier messages of the thread that still waited for an agent
   * from outside. They count as read then, so nobody is handed them later. Left out, it is only sent its own message.
   */
  readonly passOnUnread?: boolean;
  /** How long an agent from outside that no longer waits for messages still counts as listening. Defaults to 30 seconds. */
  readonly listenerGraceMs?: number;
  /** How long an agent has to confirm the messages it was handed before they go out again. Defaults to ten seconds. */
  readonly deliveryConfirmMs?: number;
  /** Replaces `@devroll/harness`, which is loaded on first use otherwise. */
  readonly harness?: AgentHarness;
  /**
   * Whether this process owns the data directory, for a product that takes its lock after making the service. Until
   * then, or on `false`, the turns of the last run are left alone: they may be another running daemon's.
   */
  readonly ownsData?: Promise<boolean>;
  /** Told about failures that no request can answer for, such as a thread that could not be written mid-turn. */
  readonly onError?: (error: unknown) => void;
  readonly now?: () => Date;
  readonly idGenerator?: () => string;
}

/** Which threads `waitForThread` resolves with. Every field narrows the match. */
export interface WaitForThreadFilter {
  readonly threadId?: string;
  readonly kind?: ThreadKind;
  /** Only a thread whose newest message was written after this time (ISO 8601). */
  readonly after?: string;
}

/** A turn the daemon's last run started and did not see the end of. */
export interface InterruptedTurn {
  readonly threadId: string;
  readonly turnId: string;
}

export interface IterationService {
  /** For `composeRoutes`; its endpoints are `iterationEndpoints`. */
  readonly routes: RouteModule<LocalDaemonInfo>;
  /** Threads as stored. `resumeToken` is in them: do not send one out of the daemon. */
  readonly store: ThreadStore;
  /** The turns running now. */
  turns(): TurnState[];
  /**
   * Resolves with the first thread that waits for an external agent: open, not claimed, no built-in turn running
   * and a user's message as its newest. `null` after `timeoutMs`, when `signal` aborts or when the service closes.
   */
  waitForThread(filter: WaitForThreadFilter, timeoutMs: number, signal?: AbortSignal): Promise<Thread | null>;
  /**
   * Deletes every thread `match` accepts, for a product whose own record of what a thread is about went away. Unlike
   * the delete route, a running turn is stopped first. Resolves with the ids of the threads deleted.
   */
  removeThreads(match: (thread: Thread) => boolean): Promise<string[]>;
  /**
   * Resolves once the turns the daemon's last run left unfinished are settled, with those turns: each thread is
   * open again with a line that says so, and neither that turn nor the one before it can be undone. A product that
   * keeps state of its own per turn puts it right from this list.
   */
  interrupted(): Promise<readonly InterruptedTurn[]>;
  close(): Promise<void>;
}

/** `setAgent`: `{ agent }`; the bare choice is read too. */
export const setAgentRequestSchema = z.union([agentChoiceSchema, z.object({ agent: agentChoiceSchema.nullable() })]);
/** `updateAgentHome`: either field, or both. */
export const updateAgentHomeRequestSchema = addAgentHomeRequestSchema.pick({ label: true, directory: true }).partial();

type Context = LocalRouteContext<LocalDaemonInfo>;

/** The home a choice names, with the id of a default home read as "no home", which is how clients send it. */
function chosenHome(choice: AgentChoice): string | null {
  return isDefaultHomeId(choice.homeId) ? null : choice.homeId;
}

const HANDOFF_NOTE = "Earlier messages are passed along as text.";

/**
 * The line a change of agent leaves in a conversation. `kept` says whether the new choice goes on with the same
 * conversation; `homeLabel` is the chosen home's name, or null for the agent's default home; `agentName` is the
 * name people know the new agent by.
 */
export function agentChangeText(previous: AgentChoice, next: AgentChoice, kept: boolean, homeLabel: string | null, agentName: string = next.agent): string {
  const moved = previous.agent !== next.agent || chosenHome(previous) !== chosenHome(next);
  if (moved) {
    const name = agentName;
    return `Switched to ${[name, homeLabel !== name && homeLabel].filter(Boolean).join(" · ")}. ${HANDOFF_NOTE}`;
  }
  const changes = [
    previous.model !== next.model && (next.model === null ? "Model changed to the agent's default." : `Model changed to ${next.model}.`),
    previous.permission !== next.permission && (next.permission === "read-only" ? "Now read-only." : "Now allowed to edit."),
  ].filter(Boolean).join(" ");
  return kept ? changes : `${changes} This starts a new session. ${HANDOFF_NOTE}`;
}

/** Most paths an undo names in the thread. */
const MAX_NAMED_PATHS = 10;

/** What an undo did, as the line it leaves in the thread. */
function undoSummary({ restored, skipped, ambiguous, wholeFolder }: CheckpointRestore): string {
  const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;
  const named = (paths: readonly string[]) => [
    ...paths.slice(0, MAX_NAMED_PATHS), ...(paths.length > MAX_NAMED_PATHS ? [`and ${paths.length - MAX_NAMED_PATHS} more`] : []),
  ].join(", ");
  if (wholeFolder) {
    const made = skipped.length === 0 ? "" : ` Left ${files(skipped.length)} in place that may be from before it: ${named(skipped)}.`;
    return restored.length === 0
      ? made === "" ? "Nothing to undo: the project folder is as it was before this turn." : `Nothing was undone.${made}`
      : `Undid ${files(restored.length)}. This turn was recorded by an older version, so the whole project folder was put back as it was before it.${made}`;
  }
  if (skipped.length === 0 && ambiguous.length === 0) {
    return restored.length === 0 ? "Nothing to undo: the files are as they were before this turn." : `Undid ${files(restored.length)}.`;
  }
  const one = skipped.length === 1;
  const left = `${files(skipped.length)} alone because ${one ? "it" : "they"} changed since: ${named(skipped)}`;
  if (ambiguous.length === 0) {
    return restored.length === 0
      ? `Nothing was undone. Left ${left}. The turn can still be undone once ${one ? "that file is as the turn left it" : "those files are as the turn left them"}.`
      : `Undid ${files(restored.length)}. Left ${left}`;
  }
  const them = ambiguous.length === 1 ? "it" : "them";
  return [
    restored.length === 0 ? "Nothing was undone." : `Undid ${files(restored.length)}.`,
    ...(skipped.length === 0 ? [] : [`Left ${left}.`]),
    `Left ${files(ambiguous.length)} alone because the agent's own edits do not explain everything that changed in ${them} while it worked: ${named(ambiguous)}.`,
    `To put ${them} back as well, undo again and confirm ${ambiguous.length === 1 ? "that file" : "those files"}.`,
  ].join(" ");
}

/** The line an undo leaves when it would put the whole folder back and was not told to. */
const WHOLE_FOLDER_QUESTION = "Nothing was undone. This turn was recorded by an older version, which kept no record of what the turn changed: "
  + "undoing it puts the whole project folder back as it was before the turn, changes made since included; files made since stay. That has to be confirmed.";

/** The line a turn leaves that the daemon's last run did not see the end of. */
const INTERRUPTED_NOTE = "The daemon stopped while the agent was working, so this turn was cut short. "
  + "What the agent had changed by then is still in the project folder, and this turn cannot be undone.";

const commentEndpoints = new Set<string>([
  "listThreads", "createThread", "getThread", "deleteThread", "postMessage", "setStatus", "claim", "release",
  "getAttachment", "listTurns", "listAgentHomes", "getDefaults", "waitForMessages", "confirmRead", "listOutsideAgents",
] satisfies (keyof typeof iterationEndpoints)[]);

export function createIterationService(options: IterationServiceOptions): IterationService {
  const agentChat = options.agentChat !== false;
  const outsideDefaults: IterationDefaults = { agent: null, recipient: "outside" };
  const requireChat = () => {
    if (!agentChat) throw iterationError("invalid_request", "Agent chat is turned off for this project");
  };
  const now = options.now ?? (() => new Date());
  const idGenerator = options.idGenerator ?? randomUUID;
  const onError = options.onError ?? (() => undefined);
  const store = createThreadStore(options.dataDirectory);
  const defaults = createDefaultsStore(options.dataDirectory);
  const harness = options.harness ? () => Promise.resolve(options.harness!) : defaultHarness;
  const checkpoints = createCheckpoints({
    projectRoot: options.projectRoot,
    refPrefix: options.checkpointRefPrefix ?? DEFAULT_CHECKPOINT_REF_PREFIX,
    exclude: [options.dataDirectory],
    onExpired: (turnIds) => void forgetTurns(turnIds).catch(onError),
  });
  const waiters = new Set<(thread: Thread | null) => void>();
  let closing: Promise<void> | undefined;

  const publish = (event: IterationEvent): void => {
    try {
      options.publish(event);
    } catch (error) {
      onError(error);
    }
  };

  const homes = createAgentHomeRegistry({
    homesFile: options.homesFile ?? defaultHomesFile(),
    adapters: options.adapters,
    probe: async (adapter, directory, signal) => (await harness()).probeAgent({ adapter, home: directory, signal }),
    idGenerator,
    ...(options.isMcpRegistered ? { isMcpRegistered: options.isMcpRegistered } : {}),
  });

  const liveClaim = (thread: Thread) => (thread.claim && Date.parse(thread.claim.expiresAt) > now().getTime() ? thread.claim : null);

  /**
   * The thread as it leaves the daemon: without its resume token, without a lease that has run out, and no longer
   * at work once its turn is over, also when the turn's end could not be written into it.
   */
  function present(thread: Thread): Thread {
    const shown: Thread = { ...turns.settled(thread), claim: liveClaim(thread) };
    delete shown.resumeToken;
    delete shown.usageBaseline;
    delete shown.activeTurnId;
    delete shown.lastTurnUndoData;
    return shown;
  }

  /** Threads whose last turn lost its checkpoint to newer ones stop offering an undo that is no longer there. */
  async function forgetTurns(turnIds: readonly string[]): Promise<void> {
    const gone = new Set(turnIds);
    const expired = (thread: Thread) => thread.lastTurnId !== null && gone.has(thread.lastTurnId);
    for (const { id } of (await store.list()).threads.filter(expired)) {
      // Not a change of the conversation, so the thread keeps its place among the others.
      const thread = await store.update(id, (current) => (expired(current) ? { ...current, lastTurnId: null } : current)).catch(() => null);
      if (thread) announce(thread);
    }
  }

  /** Tells clients and waiting agents about a thread that was written. */
  function announce(thread: Thread, type: "thread.created" | "thread.updated" = "thread.updated"): void {
    publish({ type, thread: present(thread) });
    for (const waiter of [...waiters]) waiter(thread);
    wake();
  }

  const turns = createTurnManager({
    projectRoot: options.projectRoot,
    adapters: options.adapters,
    harness,
    store,
    homes,
    checkpoints,
    publish,
    announce,
    present,
    mcpServers: options.mcpServers,
    systemPrompt: options.systemPrompt,
    beforeSend: options.beforeSend,
    autoApprove: options.autoApprove,
    onError,
    maxSessions: options.maxSessions ?? 3,
    now,
    idGenerator,
    sessionIdleMs: options.sessionIdleMs ?? 10 * 60_000,
    cancelConfirmMs: options.cancelConfirmMs ?? 5000,
    deltaIntervalMs: 50,
  });

  const listeners = createListeners({
    graceMs: options.listenerGraceMs ?? 30_000,
    now,
    onChange: (agents) => publish({ type: "outside-agents.updated", agents }),
  });
  /** The requests that wait for messages look again when a thread changed, and end when the service closes. */
  const waitingRequests = new Set<() => void>();
  const wake = () => {
    for (const request of [...waitingRequests]) request();
  };
  /**
   * The side a thread belongs to. Null in a project where nobody ever chose one, as in a product that does not offer
   * the choice: there each message says by itself whether the built-in agent is to answer it.
   */
  const sideOf = (thread: Thread, chosen: Recipient | undefined): Recipient | null =>
    thread.recipient ?? (chosen === undefined ? null : threadSide(thread) ?? chosen);
  const deliveries = createDeliveries({
    store,
    mayLeave: async () => {
      if (!agentChat) return (thread) => thread.kind === "comment";
      const { recipient } = await defaults.read();
      // A message stored for the agents outside in a thread nobody has answered is theirs, whatever is chosen since.
      return (thread) => !(sideOf(thread, recipient) === "built-in" && threadSide(thread) === "built-in");
    },
    isRunning: (threadId) => turns.isRunning(threadId),
    claimedBy: (thread) => liveClaim(thread)?.by ?? null,
    now,
    confirmMs: options.deliveryConfirmMs ?? 10_000,
    onReleased: wake,
    onError,
  });

  /** Messages for this agent as soon as there are any; empty after `timeoutMs`, when `signal` aborts or when the service closes. */
  async function takeMessages(deliveryId: string, filter: { agent: string; threadId?: string; after?: string }, timeoutMs: number, signal: AbortSignal): Promise<TakenThread[]> {
    let over = false;
    let changed: boolean;
    let resume = () => undefined as void;
    const poke = () => {
      changed = true;
      resume();
    };
    const end = () => {
      over = true;
      resume();
    };
    waitingRequests.add(poke);
    signal.addEventListener("abort", end, { once: true });
    const timer = setTimeout(end, timeoutMs);
    try {
      for (;;) {
        changed = false;
        if (closing || signal.aborted) return [];
        const taken = await deliveries.take(deliveryId, filter);
        if (taken.length > 0 || over || closing) return taken;
        // A change made while the threads were read is looked at again.
        if (!changed) await new Promise<void>((resolve) => { resume = resolve; });
        if (over && !changed) return [];
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      waitingRequests.delete(poke);
    }
  }

  const stamp = () => now().toISOString();
  const threadNotFound = () => iterationError("thread_not_found", "There is no such thread");
  const turnRunning = () => iterationError("turn_running", "The agent is still working on this thread");
  const body = <T extends object>(value: T) => ({ schemaVersion: ITERATION_SCHEMA_VERSION, ...value });

  /** Closes the thread's session and deletes it; `turn_running` while a turn runs. False when it was gone already. */
  async function removeThread(thread: Thread): Promise<boolean> {
    let lastTurnId = thread.lastTurnId;
    // Checked, closed and deleted in one step under the thread's lock, where a new turn would have to take its
    // slot: a message that arrives meanwhile finds either the thread, and is refused nothing, or no thread at all.
    const removed = await store.delete(thread.id, async (current) => {
      if (turns.isRunning(current.id)) throw turnRunning();
      await turns.closeSession(current.id);
      lastTurnId = current.lastTurnId;
    });
    if (!removed) return false;
    if (lastTurnId) await checkpoints.drop(lastTurnId).catch(onError);
    publish({ type: "thread.deleted", threadId: thread.id });
    return true;
  }

  /**
   * Settles the turns the daemon's last run left unfinished. Nothing runs them any more and nothing recorded how
   * they left the files, so their checkpoints cannot be restored; the turn before one can no longer be undone
   * either, as after any later turn.
   */
  async function settleInterrupted(): Promise<InterruptedTurn[]> {
    const found: InterruptedTurn[] = [];
    for (const { id } of (await store.list()).threads.filter((thread) => thread.activeTurnId)) {
      try {
        const cut: { turnId: string | null } = { turnId: null };
        const thread = await store.update(id, async (current) => {
          // A turn that started since is this run's own.
          if (!current.activeTurnId || turns.isRunning(current.id)) return current;
          cut.turnId = current.activeTurnId;
          for (const stale of [current.activeTurnId, current.lastTurnId]) {
            if (stale) await checkpoints.drop(stale).catch(onError);
          }
          const at = stamp();
          const note: Message = {
            id: idGenerator(), author: { kind: "agent", name: null }, text: INTERRUPTED_NOTE, createdAt: at, context: null, attachments: [], turnId: null,
          };
          return {
            ...current, status: current.status === "working" ? "open" : current.status, activeTurnId: null, lastTurnId: null,
            messages: [...current.messages, note], updatedAt: at,
          };
        });
        if (cut.turnId === null) continue;
        found.push({ threadId: id, turnId: cut.turnId });
        announce(thread);
      } catch (error) {
        onError(error);
      }
    }
    return found;
  }

  async function existing(threadId: string | undefined): Promise<Thread> {
    const thread = threadId === undefined ? null : await store.get(threadId);
    if (!thread) throw threadNotFound();
    return thread;
  }

  /**
   * Why the chosen agent cannot run with the chosen permission preset, or null: its adapter says which presets it
   * offers. An agent whose adapter is not loaded is not judged here.
   */
  function permissionProblem(choice: AgentChoice): string | null {
    const description = factsOf(options.adapters, choice.agent)?.description;
    if (!description || description.permissions.includes(choice.permission)) return null;
    return `${description.displayName} does not offer the ${choice.permission} permission. It offers ${description.permissions.join(" and ")}`;
  }

  /**
   * Refuses a choice that names an agent home that is not there or belongs to the other agent, or a permission preset
   * its agent does not offer.
   */
  async function checkChoice(choice: AgentChoice): Promise<void> {
    const unoffered = permissionProblem(choice);
    if (unoffered) throw iterationError("invalid_request", unoffered);
    if (choice.homeId === null) return;
    const home = await homes.find(choice.homeId);
    if (!home) throw iterationError("home_not_found", "There is no such agent home");
    if (home.agent !== choice.agent) throw iterationError("invalid_request", `That agent home belongs to ${home.agent}, not ${choice.agent}`);
  }

  /** Refuses to start a turn with an agent whose home is gone, or whose CLI is missing, too old or signed out. */
  async function checkAvailable(choice: AgentChoice): Promise<void> {
    const homeId = chosenHome(choice);
    const facts = factsOf(options.adapters, choice.agent);
    if (!facts) throw iterationError("agent_unavailable", adapterMissing(choice.agent));
    // A choice stored before the agent said what it offers is not run with a preset the agent lacks.
    const unoffered = permissionProblem(choice);
    if (unoffered) throw iterationError("agent_unavailable", unoffered);
    const home = await homes.find(homeId ?? defaultHomeId(choice.agent));
    if (!home || home.agent !== choice.agent) throw iterationError("agent_unavailable", "The agent home chosen for this thread is no longer there");
    const status = await homes.status(home);
    const floor = facts.description.versionFloor;
    const reason = !status.installed ? `${choice.agent} is not installed${status.error ? `: ${status.error}` : ""}`
      : !status.meetsVersionFloor ? `${choice.agent} ${status.version ?? ""} is older than ${floor}, the oldest version that works here`
      : status.signedIn === false ? `${choice.agent} is not signed in in this agent home`
      : null;
    if (reason) throw iterationError("agent_unavailable", reason);
  }

  /** The last agent chosen in a project is what its next thread starts with. */
  const rememberChoice = (choice: AgentChoice): Promise<unknown> => defaults.merge({ agent: choice }).catch(onError);

  const sameChoice = (left: AgentChoice | null, right: AgentChoice | null) => JSON.stringify(left) === JSON.stringify(right);

  /**
   * Which changes of a thread's choice go on with the same conversation of this agent, as its adapter says. An agent
   * that is not loaded cannot say, and its homes go out without it.
   */
  const sessionKeeps = (agent: string) => factsOf(options.adapters, agent)?.description.sessionKeeps ?? null;
  const withSessionKeeps = (home: AgentHomeStatus): AgentHomeStatus => {
    const keeps = sessionKeeps(home.agent);
    return keeps ? { ...home, sessionKeeps: keeps } : home;
  };
  const describedAgents = () => Object.keys(options.adapters).flatMap((kind) => factsOf(options.adapters, kind)?.description ?? []);
  const agentName = (agent: string) => factsOf(options.adapters, agent)?.description.displayName ?? agent;

  function waitingForAgent(thread: Thread, filter: WaitForThreadFilter): boolean {
    const newest = thread.messages.at(-1);
    return thread.status === "open" && thread.recipient !== "built-in" && !liveClaim(thread) && !turns.isRunning(thread.id) && newest?.author.kind === "user"
      && (filter.threadId === undefined || filter.threadId === thread.id)
      && (filter.kind === undefined || filter.kind === thread.kind)
      && (filter.after === undefined || Date.parse(newest.createdAt) > Date.parse(filter.after));
  }

  const handlers: { readonly [Name in keyof typeof iterationEndpoints]: (context: Context, params: Readonly<Record<string, string>>) => Promise<void> } = {
    async listThreads({ response, headers }) {
      const { threads, corrupt } = await store.list();
      sendJson(response, 200, body<Omit<ThreadListResponse, "schemaVersion">>({ threads: threads.map(present), corrupt }), headers);
    },

    async createThread({ request, response, headers }) {
      const draft = await readJson(request, createThreadRequestSchema, "thread");
      if (draft.kind !== "comment" || draft.agent || draft.recipient === "built-in") requireChat();
      if (draft.agent) await checkChoice(draft.agent);
      const at = stamp();
      const recipient = agentChat ? draft.recipient ?? (await defaults.read()).recipient : "outside";
      const thread = await store.create({
        schemaVersion: ITERATION_SCHEMA_VERSION,
        id: idGenerator(),
        kind: draft.kind,
        title: draft.title ?? "",
        status: "open",
        anchor: draft.anchor ?? null,
        choice: draft.choice ?? null,
        messages: [],
        agent: draft.agent ?? null,
        ...(recipient ? { recipient } : {}),
        resumeToken: null,
        claim: null,
        lastTurnId: null,
        createdAt: at,
        updatedAt: at,
      });
      if (thread.agent) await rememberChoice(thread.agent);
      announce(thread, "thread.created");
      sendJson(response, 201, body<Omit<ThreadResponse, "schemaVersion">>({ thread: present(thread) }), headers);
    },

    async getThread({ response, headers }, { threadId }) {
      sendJson(response, 200, body<Omit<ThreadResponse, "schemaVersion">>({ thread: present(await existing(threadId)) }), headers);
    },

    async deleteThread({ response, headers }, { threadId }) {
      const thread = await existing(threadId);
      if (!await removeThread(thread)) throw threadNotFound();
      sendJson(response, 200, body<Omit<ThreadDeletedResponse, "schemaVersion">>({ threadId: thread.id }), headers);
    },

    async postMessage({ request, response, headers }, { threadId }) {
      const { id, kind } = await existing(threadId);
      const form = await readMessageForm(request);
      const draft = form.message;
      if (draft.runAgent || kind !== "comment") requireChat();
      if (draft.runAgent && draft.author.kind !== "user") throw iterationError("invalid_request", "Only a user's message can start an agent turn");
      if (draft.moveTo && !draft.runAgent) throw iterationError("invalid_request", "A thread moves to the built-in agent with a message that starts it");
      const message: Message = {
        id: draft.clientMessageId,
        author: draft.author,
        text: draft.text,
        createdAt: stamp(),
        context: draft.context ?? null,
        attachments: form.screenshots.map(({ data, sha256 }) => ({
          id: idGenerator(), kind: "screenshot", mediaType: "image/png", byteLength: data.byteLength, sha256,
        })),
        turnId: null,
        // It waits for an agent from outside. One for the built-in agent gets its time of reading when that has it.
        ...(draft.author.kind === "user" && !draft.runAgent ? { readAt: null } : {}),
      };
      const started: { turn: RunningTurn | null; repeated: Message | null; handoff: string | null; waiting: Message[]; moved: boolean } = {
        turn: null, repeated: null, handoff: null, waiting: [], moved: false,
      };
      // A turn the last run left unfinished is settled before the thread takes another.
      if (draft.runAgent) await interrupted;
      let thread: Thread;
      try {
        thread = await store.update(id, async (current) => {
          started.repeated = current.messages.find((stored) => stored.id === message.id) ?? null;
          if (started.repeated) return current;
          if (draft.runAgent) {
            const fromOutside = sideOf(current, (await defaults.read()).recipient) === "outside";
            if (fromOutside && !draft.moveTo) {
              throw iterationError("outside_agent_chosen", "This thread's messages go to an agent from outside. Run the built-in agent instead to move it, or start a new thread");
            }
            if (!current.agent) throw iterationError("agent_not_set", "Choose an agent for this thread first");
            const claim = liveClaim(current);
            if (claim) throw iterationError("thread_claimed", `${claim.by} is working on this thread`);
            await checkAvailable(current.agent);
            started.turn = turns.reserve(current);
            started.moved = fromOutside;
            // What still waits is for this agent to act on, so it goes along by itself.
            if (current.handoffPending || fromOutside || options.passOnUnread) started.waiting = current.messages.filter(isUnread);
            const over = current.messages.filter((stored) => !isUnread(stored));
            // A session that starts without the conversation is told what was said so far.
            if (current.handoffPending) started.handoff = renderHandoff(over, { changedFiles: current.changedFiles });
            // One that takes the thread over is told what was said since it last spoke, also what others have read.
            else if (fromOutside) started.handoff = renderHandoff(over.slice(over.map(({ turnId }) => turnId !== null).lastIndexOf(true) + 1));
          }
          for (const [index, attachment] of message.attachments.entries()) {
            const screenshot = form.screenshots[index];
            if (screenshot) await store.writeAttachment(current.id, attachment.id, screenshot.data);
          }
          // A user's new message reopens a thread that was answered or waiting for the user.
          const reopened = draft.author.kind === "user" && (current.status === "needs-info" || current.status === "done");
          return {
            ...current,
            messages: [...current.messages, message],
            status: started.turn ? "working" : reopened ? "open" : current.status,
            // Kept with the thread until the turn's end is recorded, so a daemon that starts later can tell it was cut short.
            ...(started.turn ? { activeTurnId: started.turn.turnId } : {}),
            ...(draft.moveTo ? { recipient: draft.moveTo } : {}),
            // Until the agent has the message: when it cannot start, the next one is told what was said as well.
            ...(started.moved ? { handoffPending: true } : {}),
            updatedAt: message.createdAt,
          };
        });
      } catch (error) {
        if (started.turn) turns.abandon(started.turn);
        throw error;
      }

      if (started.repeated) {
        const repeat: Omit<MessagePostedResponse, "schemaVersion"> = { thread: present(thread), message: started.repeated, turn: turns.turn(thread.id) };
        sendJson(response, 200, body(repeat), headers);
        return;
      }
      announce(thread);
      let turn: TurnState | null = null;
      if (started.turn) {
        const attachments: AgentAttachment[] = [...started.waiting, message].flatMap((sent) => sent.attachments).map((attachment) => ({ path: store.attachmentPath(id, attachment.id), mediaType: "image/png" }));
        turn = await turns.launch(started.turn, thread, {
          text: withHandoff(renderPrompt(message.text, message.context ?? thread.anchor), started.handoff, renderWaiting(started.waiting, thread.anchor)),
          ...(attachments.length > 0 ? { attachments } : {}),
        }, new Set([...started.waiting, message].map(({ id: messageId }) => messageId)));
        thread = (await store.get(id)) ?? thread;
      }
      const stored = thread.messages.find(({ id: messageId }) => messageId === message.id) ?? message;
      sendJson(response, 201, body<Omit<MessagePostedResponse, "schemaVersion">>({ thread: present(thread), message: stored, turn }), headers);
    },

    async setStatus({ request, response, headers }, { threadId }) {
      const { status: asked, author } = await readJson(request, setStatusRequestSchema, "status");
      const thread = await store.update(threadId ?? "", (current) => {
        if (turns.isRunning(current.id)) throw turnRunning();
        // An agent is done with what it was given. What the user added since waits for it, so the thread stays open.
        const over = asked === "done" || asked === "needs-info" || (asked === "archived" && author === "agent");
        const byAgent = author === "agent" || (author === undefined && current.status === "working");
        const status = over && byAgent && current.messages.some(isUnread) ? "open" : asked;
        return current.status === status ? current : { ...current, status, updatedAt: stamp() };
      });
      announce(thread);
      sendJson(response, 200, body<Omit<ThreadResponse, "schemaVersion">>({ thread: present(thread) }), headers);
    },

    async setAgent({ request, response, headers }, { threadId }) {
      const requested = await readJson(request, setAgentRequestSchema, "agent");
      const choice = "permission" in requested ? requested : requested.agent;
      if (choice) await checkChoice(choice);
      const thread = await store.update(threadId ?? "", async (current) => {
        if (turns.isRunning(current.id)) throw turnRunning();
        if (sameChoice(current.agent, choice)) return current;
        // Another agent or home cannot continue the conversation; a new session with another model or preset can.
        const sameHome = current.agent !== null && choice !== null
          && current.agent.agent === choice.agent && chosenHome(current.agent) === chosenHome(choice);
        const sameSettings = sameHome && current.agent?.model === choice?.model && current.agent?.permission === choice?.permission;
        if (sameSettings) return { ...current, agent: choice, updatedAt: stamp() };
        await turns.closeSession(current.id);
        const keeps = choice === null ? null : sessionKeeps(choice.agent);
        const resumable = sameHome
          // An agent that cannot say may go on with the permission it had.
          && !(keeps?.permission !== true && current.agent?.permission !== choice?.permission)
          && !(keeps?.model === false && current.agent?.model !== choice?.model);
        const at = stamp();
        const next: Thread = {
          ...current,
          agent: choice,
          resumeToken: resumable ? current.resumeToken ?? null : null,
          // The session that comes next names its own model; a new conversation's size is not the old one's.
          ...(current.session ? { session: resumable ? { ...current.session, model: null } : withContext({ ...current.session, model: null }, { contextTokens: null, contextWindow: null }) } : {}),
          // A new conversation starts blank: its first prompt carries the thread so far, and its usage counts from zero.
          ...(resumable ? {} : { handoffPending: current.messages.length > 0, usageBaseline: null }),
          updatedAt: at,
        };
        // The line is for a conversation that is under way; choosing an agent before the first message leaves none.
        if (!current.agent || !choice || current.messages.length === 0) return next;
        const homeId = chosenHome(choice);
        const homeLabel = homeId === null ? null : (await homes.find(homeId))?.label ?? null;
        return withMarker(next, {
          id: idGenerator(), kind: "agent-changed", text: agentChangeText(current.agent, choice, resumable, homeLabel, agentName(choice.agent)),
          createdAt: at, afterMessageId: current.messages.at(-1)?.id ?? null,
        });
      });
      if (choice) await rememberChoice(choice);
      announce(thread);
      sendJson(response, 200, body<Omit<ThreadResponse, "schemaVersion">>({ thread: present(thread) }), headers);
    },

    async claim({ request, response, headers }, { threadId }) {
      const { by, ttlSeconds } = await readJson(request, claimRequestSchema, "claim");
      const thread = await store.update(threadId ?? "", (current) => {
        if (turns.isRunning(current.id)) throw turnRunning();
        const held = liveClaim(current);
        if (held && held.by !== by) throw iterationError("thread_claimed", `${held.by} is working on this thread`);
        return { ...current, claim: { by, expiresAt: new Date(now().getTime() + ttlSeconds * 1000).toISOString() }, updatedAt: stamp() };
      });
      announce(thread);
      sendJson(response, 200, body<Omit<ThreadResponse, "schemaVersion">>({ thread: present(thread) }), headers);
    },

    async release({ response, headers, url }, { threadId }) {
      const by = url.searchParams.get("by");
      const thread = await store.update(threadId ?? "", (current) => {
        const held = liveClaim(current);
        // Without a name the owner releases the thread; an agent can only give up its own lease.
        if (held && by !== null && held.by !== by) throw iterationError("thread_claimed", `${held.by} is working on this thread`);
        return current.claim ? { ...current, claim: null, updatedAt: stamp() } : current;
      });
      announce(thread);
      sendJson(response, 200, body<Omit<ThreadResponse, "schemaVersion">>({ thread: present(thread) }), headers);
    },

    async cancelTurn({ response, headers }, { threadId }) {
      const thread = await existing(threadId);
      sendJson(response, 200, body<Omit<TurnResponse, "schemaVersion">>({ turn: await turns.cancel(thread.id) }), headers);
    },

    async undoTurn({ request, response, headers }, { threadId }) {
      // The body may be left out: the thread's last turn is undone then, and nothing beyond its own changes.
      const asked = mediaType(request) === "application/json" ? await readJson(request, undoTurnRequestSchema, "undo") : {};
      await interrupted;
      const outcome: { result: CheckpointRestore; undone: boolean; gone: boolean; ask: boolean } = {
        result: { restored: [], skipped: [], ambiguous: [], wholeFolder: false }, undone: true, gone: false, ask: false,
      };
      const nothing = () => iterationError("nothing_to_undo", "This thread has no agent turn that can be undone");
      let undoData: string | undefined;
      const thread = await store.update(threadId ?? "", async (current) => {
        if (turns.isRunning(current.id)) throw turnRunning();
        // A turn whose end could not be written ran after the one the thread still names: that one is not undone.
        if (!current.lastTurnId || !turns.settled(current).lastTurnId) throw nothing();
        // Checked under the thread's lock: another turn may have ended since the caller looked, and the one it
        // saw is the one it meant.
        if (asked.turnId !== undefined && asked.turnId !== current.lastTurnId) {
          throw iterationError("nothing_to_undo", "Another turn has ended on this thread since. Nothing was undone.");
        }
        const at = stamp();
        const withNote = (text: string, lastTurnId: string | null): Thread => ({
          ...current,
          messages: [...current.messages, { id: idGenerator(), author: { kind: "agent", name: null }, text, createdAt: at, context: null, attachments: [], turnId: null }],
          lastTurnId,
          lastTurnUndoData: lastTurnId ? current.lastTurnUndoData : undefined,
          updatedAt: at,
        });
        const scope = await checkpoints.scope(current.lastTurnId);
        // A checkpoint without a record of the turn's end can only put the whole folder back, later changes
        // included. That is never done on the way to something else: the caller has to ask for it.
        if (scope === "folder" && asked.wholeFolder !== true) {
          outcome.result = { ...outcome.result, wholeFolder: true };
          outcome.undone = false;
          outcome.ask = true;
          return withNote(WHOLE_FOLDER_QUESTION, current.lastTurnId);
        }
        // Only the turn's own files are put back, so other threads may go on working. Putting the whole folder
        // back is different: no turn may be writing to it then.
        if (scope === "folder" && turns.turns().length > 0) throw turnRunning();
        const restored = scope === "turn" || scope === "folder"
          ? await checkpoints.restore(current.lastTurnId, turns.turns().map(({ turnId }) => turnId), { wholeFolder: asked.wholeFolder === true, ambiguous: asked.ambiguous })
          : null;
        if (!restored) {
          // The checkpoint is gone, or its record of the turn's end is: the thread stops offering what cannot be done.
          await checkpoints.drop(current.lastTurnId).catch(onError);
          outcome.gone = true;
          return { ...current, lastTurnId: null };
        }
        outcome.result = restored;
        // The turn can still be undone while nothing was put back and files may yet be as it left them, and while
        // files wait for the caller to say they are the turn's.
        outcome.undone = (restored.restored.length > 0 || restored.skipped.length === 0) && restored.ambiguous.length === 0;
        if (outcome.undone) {
          await checkpoints.drop(current.lastTurnId);
          undoData = current.lastTurnUndoData;
        }
        return withNote(undoSummary(restored), outcome.undone ? null : current.lastTurnId);
      });
      announce(thread);
      if (outcome.gone) throw nothing();
      if (undoData !== undefined) await options.onTurnUndone?.(present(thread), undoData, outcome.result).catch(onError);
      const answer: Omit<TurnUndoneResponse, "schemaVersion"> = {
        thread: present(thread), ...outcome.result, undone: outcome.undone, ...(outcome.ask ? { needsConfirmation: "whole-folder" } : {}),
      };
      sendJson(response, 200, body(answer), headers);
    },

    async respondApproval({ request, response, headers }, { threadId, approvalId }) {
      const answer = await readJson(request, approvalResponseSchema, "approval answer");
      const thread = await existing(threadId);
      const decision = answer.behavior === "allow"
        ? { behavior: "allow" } as const
        : { behavior: "deny", ...(answer.message === undefined ? {} : { message: answer.message }) } as const;
      const turn = await turns.respond(thread.id, approvalId ?? "", decision);
      sendJson(response, 200, body<Omit<TurnResponse, "schemaVersion">>({ turn }), headers);
    },

    async getAttachment({ response, headers }, { threadId, attachmentId }) {
      const thread = await existing(threadId);
      const listed = thread.messages.some(({ attachments }) => attachments.some(({ id }) => id === attachmentId));
      const data = listed && attachmentId !== undefined ? await store.readAttachment(thread.id, attachmentId) : null;
      if (!data) throw notFound();
      sendBytes(response, "image/png", data, headers);
    },

    async listTurns({ response, headers }) {
      sendJson(response, 200, body<Omit<TurnListResponse, "schemaVersion">>({ turns: turns.turns() }), headers);
    },

    async listAgentHomes({ response, headers, url }) {
      if (!agentChat) {
        sendJson(response, 200, body<Omit<AgentHomeListResponse, "schemaVersion">>({ homes: [], agents: [] }), headers);
        return;
      }
      if (url.searchParams.has("refresh")) homes.forget();
      sendJson(response, 200, body<Omit<AgentHomeListResponse, "schemaVersion">>({ homes: (await homes.statuses()).map(withSessionKeeps), agents: describedAgents() }), headers);
    },

    async addAgentHome({ request, response, headers }) {
      const home = await homes.add(await readJson(request, addAgentHomeRequestSchema, "agent home"));
      publish({ type: "agent-homes.updated" });
      sendJson(response, 201, body<Omit<AgentHomeResponse, "schemaVersion">>({ home: withSessionKeeps(await homes.status(home)) }), headers);
    },

    async updateAgentHome({ request, response, headers }, { homeId }) {
      const changes = await readJson(request, updateAgentHomeRequestSchema, "agent home");
      const before = await homes.find(homeId ?? "");
      const moves = before !== null && changes.directory !== undefined && changes.directory !== before.directory;
      const users = moves ? (await store.list()).threads.filter(({ agent }) => agent?.homeId === before.id) : [];
      if (users.some(({ id }) => turns.isRunning(id))) throw turnRunning();
      const home = await homes.update(homeId ?? "", changes);
      // Another folder may be another account: no conversation begun with the old one goes on.
      for (const { id } of users) {
        const thread = await store.update(id, async (current) => {
          if (turns.isRunning(current.id)) return current;
          await turns.closeSession(current.id);
          return { ...current, resumeToken: null, usageBaseline: null, handoffPending: current.messages.length > 0 };
        }).catch(onError);
        if (thread) announce(thread);
      }
      publish({ type: "agent-homes.updated" });
      sendJson(response, 200, body<Omit<AgentHomeResponse, "schemaVersion">>({ home: withSessionKeeps(await homes.status(home)) }), headers);
    },

    async removeAgentHome({ response, headers }, { homeId }) {
      await homes.remove(homeId ?? "");
      publish({ type: "agent-homes.updated" });
      sendJson(response, 200, body<Omit<AgentHomeRemovedResponse, "schemaVersion">>({ homeId: homeId ?? "" }), headers);
    },

    async registerMcp({ response, headers }, { homeId }) {
      const home = await homes.find(homeId ?? "");
      if (!home) throw iterationError("home_not_found", "There is no such agent home");
      if (!options.registerMcpInHome) throw iterationError("invalid_request", "This product registers no MCP server in agent homes");
      try {
        await options.registerMcpInHome(home);
      } catch (error) {
        throw iterationError("agent_unavailable", `The MCP server could not be registered: ${errorMessage(error)}`);
      }
      homes.forget(home);
      publish({ type: "agent-homes.updated" });
      sendJson(response, 200, body<Omit<AgentHomeResponse, "schemaVersion">>({ home: withSessionKeeps(await homes.status(home)) }), headers);
    },

    async getDefaults({ response, headers }) {
      sendJson(response, 200, body<Omit<DefaultsResponse, "schemaVersion">>({ defaults: agentChat ? await defaults.read() : outsideDefaults }), headers);
    },

    async setDefaults({ request, response, headers }) {
      const changes = await readJson(request, setDefaultsRequestSchema, "defaults");
      if ("agent" in changes && changes.agent) await checkChoice(changes.agent);
      const { before, after } = await defaults.merge(changes);
      if (before.recipient !== after.recipient) publish({ type: "defaults.updated", defaults: after });
      sendJson(response, 200, body<Omit<DefaultsResponse, "schemaVersion">>({ defaults: after }), headers);
    },

    async waitForMessages({ request, response, headers }) {
      const { agent, timeoutMs, threadId, after } = await readJson(request, waitForMessagesRequestSchema, "wait");
      const gone = new AbortController();
      const deliveryId = idGenerator();
      const leave = listeners.arrive(agent);
      // The connection broke before the answer was out: what was set aside for it waits again at once.
      response.once("close", () => {
        leave();
        if (response.writableFinished) return;
        gone.abort();
        deliveries.release(deliveryId);
      });
      const filter = { agent, ...(threadId === undefined ? {} : { threadId }), ...(after === undefined ? {} : { after }) };
      const taken = await takeMessages(deliveryId, filter, timeoutMs, gone.signal);
      if (gone.signal.aborted || response.destroyed) {
        leave();
        deliveries.release(deliveryId);
        return;
      }
      sendJson(response, 200, body<Omit<WaitForMessagesResponse, "schemaVersion">>({
        deliveryId: taken.length > 0 ? deliveryId : null,
        deliveries: taken.map(({ thread, messageIds }) => ({ thread: present(thread), messageIds })),
      }), headers);
    },

    async confirmRead({ request, response, headers }, { threadId }) {
      const read = await readJson(request, confirmReadRequestSchema, "confirmation");
      const { thread, messageIds, changed } = await deliveries.confirm(threadId ?? "", read);
      if (changed) announce(thread);
      sendJson(response, 200, body<Omit<ReadConfirmedResponse, "schemaVersion">>({ thread: present(thread), messageIds }), headers);
    },

    async listOutsideAgents({ response, headers }) {
      sendJson(response, 200, body<Omit<OutsideAgentListResponse, "schemaVersion">>({ agents: listeners.list() }), headers);
    },
  };

  // Started with the service: what the last run left half done is put right before a thread is undone or run again.
  const interrupted = (options.ownsData ?? Promise.resolve(true)).then((owned) => owned ? settleInterrupted() : []).catch((error: unknown) => {
    onError(error);
    return [];
  });

  const endpoints = agentChat ? iterationEndpoints
    : Object.fromEntries(Object.entries(iterationEndpoints).filter(([name]) => commentEndpoints.has(name)));
  return {
    routes: defineRoutes({ prefix: options.prefix ?? DEFAULT_ITERATION_PREFIX, endpoints, handlers }),
    store,
    turns: () => turns.turns(),
    interrupted: () => interrupted,

    async removeThreads(match) {
      const removed: string[] = [];
      for (const thread of (await store.list()).threads.filter(match)) {
        try {
          if (turns.isRunning(thread.id)) await turns.cancel(thread.id);
          if (await removeThread(thread)) removed.push(thread.id);
        } catch (error) {
          onError(error);
        }
      }
      return removed;
    },

    waitForThread(filter, timeoutMs, signal) {
      if (closing || signal?.aborted) return Promise.resolve(null);
      return new Promise<Thread | null>((resolve) => {
        const settle = (thread: Thread | null) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          waiters.delete(waiter);
          resolve(thread && present(thread));
        };
        const waiter = (thread: Thread | null) => {
          if (thread === null || waitingForAgent(thread, filter)) settle(thread);
        };
        const onAbort = () => settle(null);
        const timer = setTimeout(() => settle(null), Math.max(0, timeoutMs));
        signal?.addEventListener("abort", onAbort, { once: true });
        // Listening starts before the stored threads are read, so a message written meanwhile is not missed.
        waiters.add(waiter);
        store.list().then(({ threads }) => {
          // The thread that has waited longest goes first.
          const waiting = threads.filter((thread) => waitingForAgent(thread, filter)).at(-1);
          if (waiting && waiters.has(waiter)) settle(waiting);
        }, (error: unknown) => {
          onError(error);
          settle(null);
        });
      });
    },

    close() {
      closing ??= (async () => {
        for (const waiter of [...waiters]) waiter(null);
        wake();
        listeners.close();
        deliveries.close();
        await interrupted;
        await turns.close();
      })();
      return closing;
    },
  };
}
