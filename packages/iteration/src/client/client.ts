import { z } from "zod";
import {
  agentDescriptionSchema, agentHomeStatusSchema, defaultsSchema, iterationEndpoints, iterationEventSchema, outsideAgentSchema, threadSchema, turnStateSchema,
  type AgentChoice, type AgentDescription, type AgentHomeStatus, type AgentKind, type CreateThreadRequest, type IterationErrorCode,
  type IterationDefaults, type IterationEvent, type MessageContext, type OutsideAgent, type PostMessageRequest, type Recipient, type Thread,
  type ThreadStatus, type TurnState,
} from "../protocol.js";

export interface IterationRequestInit {
  method?: "GET" | "POST" | "DELETE";
  json?: unknown;
  form?: FormData;
  signal?: AbortSignal;
}

export interface IterationTransport {
  /** Performs an authenticated request against the daemon; `path` is relative to the iteration mount (e.g. "/threads"). */
  request(path: string, init?: IterationRequestInit): Promise<Response>;
  /** Subscribes to daemon events (already parsed JSON); returns unsubscribe. The host owns the WebSocket. */
  subscribe(listener: (event: unknown) => void): () => void;
  /** URL for an attachment image the page may put in <img>, or a fetch-to-blob helper when a token header is needed. */
  attachmentUrl(threadId: string, attachmentId: string): Promise<string>;
}

export type { IterationDefaults };

/** `idle` before the first `refresh()`, `loading` while one runs, then `ready` or `error`. */
export type IterationConnection = "idle" | "loading" | "ready" | "error";

export interface IterationState {
  /** Sorted by `updatedAt`, newest first. */
  readonly threads: readonly Thread[];
  /** The latest turn of each thread, by thread id. A finished turn stays until the thread's next turn replaces it. */
  readonly turns: ReadonlyMap<string, TurnState>;
  readonly homes: readonly AgentHomeStatus[];
  /** What the daemon says about each agent it can run. Absent or empty with a daemon that does not say. */
  readonly agents?: readonly AgentDescription[];
  readonly defaults: IterationDefaults | null;
  /** The agents from outside that wait for messages. Absent until `listOutsideAgents()` ran or the daemon said so. */
  readonly outsideAgents?: readonly OutsideAgent[];
  readonly connection: IterationConnection;
}

export interface PostMessageInput {
  text: string;
  context?: MessageContext | null;
  /** true: the daemon's built-in agent answers. false: the message is stored for an external agent. */
  runAgent: boolean;
  /** The user moves the thread to the built-in agent with this message. */
  moveTo?: "built-in";
  /** PNG images, sent as `screenshot` parts. */
  screenshots?: readonly Blob[];
  /** Name shown for the user; null when omitted. */
  authorName?: string | null;
}

export interface ApprovalResponse {
  behavior: "allow" | "deny";
  message?: string;
}

export interface UndoTurnOptions {
  /** The turn the user means to undo. When it is no longer the thread's last turn, nothing is undone. */
  turnId?: string;
  /** The user agreed to put the whole project folder back, changes made since the turn included. */
  wholeFolder?: boolean;
  /** The user agreed to also put back the files somebody else may have changed during the turn: all, or the paths they were shown. */
  ambiguous?: boolean | readonly string[];
}

/** What an undo did. A daemon that says less than this is read as having undone the turn and left nothing. */
export interface UndoTurnResult {
  /** Paths that were put back as they were before the turn. */
  readonly restored: readonly string[];
  /** Paths left alone because they were changed again since the turn. */
  readonly skipped: readonly string[];
  /**
   * Paths left alone because the owner or another agent may have changed them during the turn. An undo
   * with `ambiguous: true` puts them back as well.
   */
  readonly ambiguous: readonly string[];
  /** True when the undo is of the whole project folder: the turn was recorded without what it changed. */
  readonly wholeFolder: boolean;
  /** False when the turn can still be undone: nothing could be put back, or something waits for the user to agree. */
  readonly undone: boolean;
  /**
   * `"whole-folder"` when nothing was changed because the undo would put the whole project folder back. It
   * happens once the user agrees and the undo is sent again with `wholeFolder: true`.
   */
  readonly needsConfirmation: "whole-folder" | null;
}

const pathList = z.array(z.string()).catch([]);
const undoResultSchema = z.object({
  restored: pathList, skipped: pathList, ambiguous: pathList,
  wholeFolder: z.boolean().catch(false),
  undone: z.boolean().catch(true),
  needsConfirmation: z.literal("whole-folder").nullable().catch(null),
});

/** Reads the answer to an undo. Fields that are missing or of another shape count as not said. */
function readUndoResult(body: unknown): UndoTurnResult {
  const said = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
  return undoResultSchema.parse({
    restored: said.restored, skipped: said.skipped, ambiguous: said.ambiguous,
    wholeFolder: said.wholeFolder, undone: said.undone, needsConfirmation: said.needsConfirmation ?? null,
  });
}

/** A request the daemon refused, or a response the client could not read. */
export class IterationRequestError extends Error {
  readonly status: number;
  readonly code: IterationErrorCode | string;

  constructor(status: number, code: IterationErrorCode | string, message: string) {
    super(message);
    this.name = "IterationRequestError";
    this.status = status;
    this.code = code;
  }
}

export interface IterationClient {
  getState(): IterationState;
  /** Calls `listener` after every state change; returns unsubscribe. */
  subscribe(listener: (state: IterationState) => void): () => void;
  /** Loads threads, running turns, agent homes and defaults. */
  refresh(): Promise<void>;
  createThread(request: CreateThreadRequest): Promise<Thread>;
  getThread(threadId: string): Promise<Thread>;
  deleteThread(threadId: string): Promise<void>;
  /** Sends a user message. The turn it starts, if any, is in the state when this resolves. */
  postMessage(threadId: string, input: PostMessageInput): Promise<Thread>;
  /** `author`: who asked for it. A thread the user closes is closed, also while a message in it waits for an agent. */
  setStatus(threadId: string, status: ThreadStatus, author?: "user"): Promise<Thread>;
  setAgent(threadId: string, agent: AgentChoice): Promise<Thread>;
  cancelTurn(threadId: string): Promise<void>;
  /**
   * Undoes the thread's last turn. With `turnId`, only when that is still the thread's last turn: a turn that
   * ended since the user looked is not undone in its place. Resolves with what was done and what waits for the
   * user to agree: see `UndoTurnResult`.
   */
  undoTurn(threadId: string, options?: UndoTurnOptions): Promise<UndoTurnResult>;
  respondApproval(threadId: string, approvalId: string, response: ApprovalResponse): Promise<void>;
  /** Reads the homes; `refresh` makes the daemon probe every home again first. */
  listAgentHomes(options?: { refresh?: boolean }): Promise<AgentHomeStatus[]>;
  addAgentHome(home: { agent: AgentKind; label: string; directory: string | null }): Promise<AgentHomeStatus[]>;
  updateAgentHome(homeId: string, changes: { label?: string; directory?: string | null }): Promise<AgentHomeStatus[]>;
  removeAgentHome(homeId: string): Promise<AgentHomeStatus[]>;
  registerMcp(homeId: string): Promise<AgentHomeStatus[]>;
  getDefaults(): Promise<IterationDefaults>;
  /** Changes the fields given; the others stay. */
  setDefaults(defaults: Pick<IterationDefaults, "agent"> & Partial<IterationDefaults>): Promise<IterationDefaults>;
  /** Chooses who gets the user's messages. With "outside", the daemon starts no turn of its own agent. */
  setRecipient(recipient: Recipient): Promise<IterationDefaults>;
  /** Asks which agents from outside listen now. Later changes come as events. */
  listOutsideAgents(): Promise<readonly OutsideAgent[]>;
  /** See `IterationTransport.attachmentUrl`. */
  attachmentUrl(threadId: string, attachmentId: string): Promise<string>;
  /** Stops listening to daemon events. */
  dispose(): void;
}

const errorBodySchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** Turns a failed response into the error the daemon described, or a generic one when the body is not the error shape. */
export async function errorFromResponse(response: Response): Promise<IterationRequestError> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = errorBodySchema.safeParse(body);
  if (parsed.success) return new IterationRequestError(response.status, parsed.data.error.code, parsed.data.error.message);
  return new IterationRequestError(response.status, "http_error", `The daemon answered ${response.status}.`);
}

/** A new idempotency key in the protocol's id format. */
export function newClientMessageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `m${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** The multipart body of `postMessage`: a JSON `message` part, then one `screenshot` part per image. */
export function buildMessageForm(message: PostMessageRequest, screenshots: readonly Blob[] = []): FormData {
  const form = new FormData();
  form.append("message", new Blob([JSON.stringify(message)], { type: "application/json" }));
  screenshots.forEach((screenshot, index) => form.append("screenshot", screenshot, `screenshot-${index + 1}.png`));
  return form;
}

function sortThreads(threads: readonly Thread[]): Thread[] {
  return [...threads].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

function withoutKey<V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

/** The state after `event`. Pure; `agent-homes.updated` changes nothing here (the client re-reads the homes). */
export function reduceIterationEvent(state: IterationState, event: IterationEvent, now: () => string = () => new Date().toISOString()): IterationState {
  switch (event.type) {
    case "thread.created":
    case "thread.updated":
      return { ...state, threads: sortThreads([...state.threads.filter(({ id }) => id !== event.thread.id), event.thread]) };
    case "thread.deleted":
      return { ...state, threads: state.threads.filter(({ id }) => id !== event.threadId), turns: withoutKey(state.turns, event.threadId) };
    case "turn.updated":
      return { ...state, turns: new Map(state.turns).set(event.turn.threadId, event.turn) };
    case "turn.delta": {
      const known = state.turns.get(event.threadId);
      const turn: TurnState = known && known.turnId === event.turnId
        ? { ...known, draftText: known.draftText + event.text }
        // The delta can arrive before the turn's first `turn.updated`.
        : { threadId: event.threadId, turnId: event.turnId, status: "running", draftText: event.text, tools: [], approval: null, startedAt: now() };
      return { ...state, turns: new Map(state.turns).set(event.threadId, turn) };
    }
    case "defaults.updated":
      return { ...state, defaults: event.defaults };
    case "outside-agents.updated":
      return { ...state, outsideAgents: event.agents };
    case "agent-homes.updated":
      return state;
  }
}

type EndpointName = keyof typeof iterationEndpoints;

/**
 * The threads that events named while a refresh was loading its lists, by thread id. A list read before such an event
 * is older than what the event said, and no later event would correct it: a turn that ended meanwhile would be shown
 * as running again. What an event said can be old too, but then a newer event is on its way.
 */
interface Overtaken {
  /** Created or updated. */
  readonly threads: Set<string>;
  readonly deleted: Set<string>;
  /** Threads whose turn was sent whole. */
  readonly turns: Set<string>;
}

function route(name: EndpointName, params: Readonly<Record<string, string>> = {}): { method: "GET" | "POST" | "DELETE"; path: string } {
  const { method, path } = iterationEndpoints[name];
  return {
    method,
    path: path.replace(/:([A-Za-z]+)/g, (_match, key: string) => {
      const value = params[key];
      if (value === undefined) throw new Error(`Missing ${key} for ${name}`);
      return encodeURIComponent(value);
    }),
  };
}

/** Reads `body[key]`, or `body` itself when the daemon answers with the bare value. */
function unwrap<T>(schema: z.ZodType<T>, body: unknown, key: string, status: number): T {
  const candidates = typeof body === "object" && body !== null && key in body ? [(body as Record<string, unknown>)[key], body] : [body];
  for (const candidate of candidates) {
    const parsed = schema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  throw new IterationRequestError(status, "invalid_response", `The daemon's answer has no valid "${key}".`);
}

export function createIterationClient(transport: IterationTransport): IterationClient {
  let state: IterationState = { threads: [], turns: new Map(), homes: [], defaults: null, connection: "idle" };
  const listeners = new Set<(state: IterationState) => void>();

  const setState = (next: IterationState): void => {
    if (next === state) return;
    state = next;
    for (const listener of [...listeners]) listener(state);
  };

  /** One entry per refresh that is loading its lists. */
  const refreshes = new Set<Overtaken>();
  /** The refresh that began last: what an earlier one read is older. */
  let latest: Overtaken | null = null;

  /** Applies an event, or an answer that says the same, and notes it for the refreshes that are loading. */
  const apply = (event: IterationEvent): void => {
    for (const newer of refreshes) {
      if (event.type === "thread.deleted") newer.deleted.add(event.threadId);
      else if (event.type === "thread.created" || event.type === "thread.updated") newer.threads.add(event.thread.id);
      // A delta is a part of a draft, not the turn: only a whole turn replaces the listed one.
      else if (event.type === "turn.updated") newer.turns.add(event.turn.threadId);
    }
    setState(reduceIterationEvent(state, event));
  };

  const call = async (name: EndpointName, params?: Readonly<Record<string, string>>, body?: { json?: unknown; form?: FormData }): Promise<{ status: number; body: unknown }> => {
    const { method, path } = route(name, params);
    const response = await transport.request(path, { method, ...body });
    if (!response.ok) throw await errorFromResponse(response);
    return { status: response.status, body: await response.json().catch(() => null) };
  };

  /** Takes a thread from an answer. Events can overtake the answer, so one older than what is already known is not applied. */
  const applyThread = (thread: Thread): void => {
    const known = state.threads.find(({ id }) => id === thread.id);
    if (!known || known.updatedAt <= thread.updatedAt) apply({ type: "thread.updated", thread });
  };

  const turnInSchema = z.object({ turn: turnStateSchema });
  const callForThread = async (name: EndpointName, threadId: string, body?: { json?: unknown; form?: FormData }): Promise<Thread> => {
    const result = await call(name, { threadId }, body);
    const thread = unwrap(threadSchema, result.body, "thread", result.status);
    applyThread(thread);
    const started = turnInSchema.safeParse(result.body);
    if (started.success && state.turns.get(threadId)?.turnId !== started.data.turn.turnId) {
      apply({ type: "turn.updated", turn: started.data.turn });
    }
    return thread;
  };

  const homesSchema = z.array(agentHomeStatusSchema);
  /** The agents in an answer. One that does not match the protocol is left out: the rest still show. */
  const readAgents = (body: unknown): AgentDescription[] => {
    const listed = z.object({ agents: z.array(z.unknown()) }).safeParse(body);
    return listed.success ? listed.data.agents.flatMap((agent) => agentDescriptionSchema.safeParse(agent).data ?? []) : [];
  };
  const listAgentHomes = async (options: { refresh?: boolean } = {}): Promise<AgentHomeStatus[]> => {
    const { method, path } = route("listAgentHomes");
    const response = await transport.request(options.refresh ? `${path}?refresh=1` : path, { method });
    if (!response.ok) throw await errorFromResponse(response);
    const result = { status: response.status, body: await response.json().catch(() => null) as unknown };
    const homes = unwrap(homesSchema, result.body, "homes", result.status);
    setState({ ...state, homes, agents: readAgents(result.body) });
    return homes;
  };
  /** Home changes answer in shapes this client does not rely on; it re-reads the list instead. */
  const changeHomes = async (name: EndpointName, params?: Readonly<Record<string, string>>, json?: unknown): Promise<AgentHomeStatus[]> => {
    await call(name, params, json === undefined ? undefined : { json });
    return listAgentHomes();
  };

  /** By thread, the last message whose answer did not arrive. */
  const unanswered = new Map<string, { readonly content: string; readonly screenshots: readonly Blob[]; readonly clientMessageId: string }>();

  // The daemon also remembers a choice made by creating or updating a thread. Share it with every
  // composer immediately, but write in pick order so a slow earlier request cannot win on reload.
  let saving: Promise<void> | null = null;
  let saved: IterationDefaults | null = null;
  async function choosing<T>(changes: Partial<IterationDefaults>, save: () => Promise<T>): Promise<T> {
    if (!saving) saved = state.defaults;
    const over = (known: IterationDefaults | null): IterationDefaults => ({ ...(known ?? { agent: null }), ...changes });
    const request = saving ? saving.then(save) : save();
    const done = request.then(() => { saved = over(saved); }, () => undefined);
    saving = done;
    setState({ ...state, defaults: over(state.defaults) });
    try {
      return await request;
    } catch (error) {
      if (saving === done) setState({ ...state, defaults: saved });
      throw error;
    } finally {
      if (saving === done) saving = null;
    }
  }

  const readDefaults = (result: { status: number; body: unknown }): IterationDefaults => {
    const defaults = unwrap(defaultsSchema, result.body, "defaults", result.status);
    setState({ ...state, defaults });
    return defaults;
  };

  const unsubscribe = transport.subscribe((raw) => {
    const parsed = iterationEventSchema.safeParse(raw);
    if (!parsed.success) return;
    if (parsed.data.type === "agent-homes.updated") void listAgentHomes().catch(() => undefined);
    // While a choice of this client is on its way, what it chose is newer than what the daemon says.
    else if (parsed.data.type === "defaults.updated" && saving) return;
    else apply(parsed.data);
  });

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async refresh() {
      const previousDefaults = saving ? undefined : state.defaults;
      // The lists come in at different times (the homes last: the daemon asks every agent's CLI), and events go on meanwhile.
      const newer: Overtaken = { threads: new Set(), deleted: new Set(), turns: new Set() };
      refreshes.add(newer);
      latest = newer;
      setState({ ...state, connection: "loading" });
      try {
        const [threads, turns, homes, defaults] = await Promise.all([call("listThreads"), call("listTurns"), call("listAgentHomes"), call("getDefaults")]);
        if (latest !== newer) return;
        const listed = new Map(unwrap(z.array(threadSchema), threads.body, "threads", threads.status).map((thread) => [thread.id, thread]));
        const running = new Map(unwrap(z.array(turnStateSchema), turns.body, "turns", turns.status).map((turn) => [turn.threadId, turn]));
        // What an event said since the refresh began stays; for a thread, unless the list has a later state of it.
        for (const id of newer.threads) {
          const known = state.threads.find((thread) => thread.id === id);
          const inList = listed.get(id);
          if (known && (!inList || inList.updatedAt <= known.updatedAt)) listed.set(id, known);
        }
        for (const id of newer.turns) {
          const known = state.turns.get(id);
          if (known) running.set(id, known);
        }
        for (const id of newer.deleted) {
          listed.delete(id);
          running.delete(id);
        }
        setState({
          ...state,
          threads: sortThreads([...listed.values()]),
          turns: running,
          homes: unwrap(homesSchema, homes.body, "homes", homes.status),
          agents: readAgents(homes.body),
          defaults: state.defaults === previousDefaults ? unwrap(defaultsSchema, defaults.body, "defaults", defaults.status) : state.defaults,
          connection: "ready",
        });
      } catch (error) {
        if (latest !== newer) return;
        setState({ ...state, connection: "error" });
        throw error;
      } finally {
        refreshes.delete(newer);
      }
    },
    createThread(request) {
      const create = async () => {
        const result = await call("createThread", undefined, { json: request });
        const thread = unwrap(threadSchema, result.body, "thread", result.status);
        apply({ type: "thread.created", thread });
        return thread;
      };
      return request.agent ? choosing({ agent: request.agent }, create) : create();
    },
    getThread: (threadId) => callForThread("getThread", threadId),
    async deleteThread(threadId) {
      await call("deleteThread", { threadId });
      apply({ type: "thread.deleted", threadId });
    },
    async postMessage(threadId, input) {
      const message: Omit<PostMessageRequest, "clientMessageId"> = {
        text: input.text,
        author: { kind: "user", name: input.authorName ?? null },
        context: input.context ?? null,
        runAgent: input.runAgent,
        ...(input.moveTo ? { moveTo: input.moveTo } : {}),
      };
      // The daemon may have stored a message whose answer was lost: sent again unchanged, it keeps its id and is stored once.
      const content = JSON.stringify(message);
      const known = unanswered.get(threadId);
      const again = known?.content === content && known.screenshots.length === (input.screenshots?.length ?? 0)
        && known.screenshots.every((screenshot, index) => screenshot === input.screenshots?.[index]);
      const clientMessageId = again ? known.clientMessageId : newClientMessageId();
      unanswered.set(threadId, { content, screenshots: [...(input.screenshots ?? [])], clientMessageId });
      const thread = await callForThread("postMessage", threadId, { form: buildMessageForm({ ...message, clientMessageId }, input.screenshots) });
      if (unanswered.get(threadId)?.clientMessageId === clientMessageId) unanswered.delete(threadId);
      return thread;
    },
    setStatus: (threadId, status, author) => callForThread("setStatus", threadId, { json: { status, ...(author ? { author } : {}) } }),
    setAgent: (threadId, agent) => choosing({ agent }, () => callForThread("setAgent", threadId, { json: { agent } })),
    async cancelTurn(threadId) {
      await call("cancelTurn", { threadId });
    },
    async undoTurn(threadId, options = {}) {
      // Only what was asked for is sent: without a body the daemon undoes the last turn and takes nothing as agreed.
      const asked = {
        ...(options.turnId === undefined ? {} : { turnId: options.turnId }),
        ...(options.wholeFolder ? { wholeFolder: true } : {}),
        ...(options.ambiguous ? { ambiguous: options.ambiguous } : {}),
      };
      const result = await call("undoTurn", { threadId }, Object.keys(asked).length === 0 ? undefined : { json: asked });
      const thread = z.object({ thread: threadSchema }).safeParse(result.body);
      if (thread.success) applyThread(thread.data.thread);
      return readUndoResult(result.body);
    },
    async respondApproval(threadId, approvalId, response) {
      await call("respondApproval", { threadId, approvalId }, { json: response });
    },
    listAgentHomes,
    addAgentHome: (home) => changeHomes("addAgentHome", undefined, home),
    updateAgentHome: (homeId, changes) => changeHomes("updateAgentHome", { homeId }, changes),
    removeAgentHome: (homeId) => changeHomes("removeAgentHome", { homeId }),
    registerMcp: (homeId) => changeHomes("registerMcp", { homeId }),
    getDefaults: async () => readDefaults(await call("getDefaults")),
    setDefaults: (defaults) => choosing(defaults, async () => {
      const result = await call("setDefaults", undefined, { json: defaults });
      return unwrap(defaultsSchema, result.body, "defaults", result.status);
    }),
    setRecipient: (recipient) => choosing({ recipient }, async () => {
      const result = await call("setDefaults", undefined, { json: { recipient } });
      return unwrap(defaultsSchema, result.body, "defaults", result.status);
    }),
    async listOutsideAgents() {
      const result = await call("listOutsideAgents");
      const agents = unwrap(z.array(outsideAgentSchema), result.body, "agents", result.status);
      setState({ ...state, outsideAgents: agents });
      return agents;
    },
    attachmentUrl: (threadId, attachmentId) => transport.attachmentUrl(threadId, attachmentId),
    dispose() {
      unsubscribe();
      listeners.clear();
    },
  };
}
