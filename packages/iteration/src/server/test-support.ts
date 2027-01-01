import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeRoutes, startLocalDaemon, type LocalDaemonInfo, type RunningLocalDaemon } from "@devroll/local-daemon";
import type {
  AgentAdapter, AgentCapabilities, AgentEvent, AgentProbe, AgentSession, AgentUserMessage, ApprovalDecision, CreateAgentSessionOptions,
} from "@devroll/harness";
import { iterationEventSchema, type IterationEvent } from "../protocol.js";
import type { AgentHarness } from "./harness.js";
import { createIterationService, type IterationService, type IterationServiceOptions } from "./service.js";

const cleanups: Array<() => Promise<void>> = [];

/** Runs everything the helpers below registered, newest first. Call from `afterEach`. */
export async function cleanUp(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export async function temporaryDirectory(label: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), `devroll-iteration-${label}-`)));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Runs Git in a test repository, with an identity so commits work on a machine that has none set. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
}

/** Ids in the protocol's format that count up, so a test can name them. */
export function countingIds(prefix = "id"): () => string {
  let count = 0;
  return () => `${prefix}-${String(++count).padStart(6, "0")}`;
}

type SessionOptions = Omit<CreateAgentSessionOptions, "adapter">;

/** An agent session held in memory: a test reads what it was sent and decides what it reports. */
export class FakeSession implements AgentSession {
  readonly sent: AgentUserMessage[] = [];
  readonly answers: Array<{ approvalId: string; decision: ApprovalDecision }> = [];
  cancelCalls = 0;
  closeCalls = 0;
  /** Set false for a CLI that ignores a cancel request. */
  confirmsCancel = true;
  /** Set to make `send` fail. */
  sendError: Error | null = null;
  readonly closed: Promise<void>;
  readonly events: AsyncIterable<AgentEvent>;
  readonly #queue: AgentEvent[] = [];
  #wake: (() => void) | null = null;
  #over = false;
  #resolveClosed!: () => void;
  #turns = 0;

  constructor(readonly id: string, readonly capabilities: AgentCapabilities, readonly options: SessionOptions) {
    this.closed = new Promise((resolve) => { this.#resolveClosed = resolve; });
    this.events = { [Symbol.asyncIterator]: () => this.#iterate() };
  }

  async *#iterate(): AsyncGenerator<AgentEvent> {
    for (;;) {
      const event = this.#queue.shift();
      if (event) {
        yield event;
        if (event.type === "session.ended") return;
        continue;
      }
      if (this.#over) return;
      await new Promise<void>((resolve) => { this.#wake = resolve; });
    }
  }

  /** The id the session gave its running turn. */
  get turnId(): string {
    return `agent-turn-${this.#turns}`;
  }

  emit(...events: AgentEvent[]): void {
    this.#queue.push(...events);
    this.#wake?.();
    this.#wake = null;
  }

  /** Reports the session with a resume token, as a CLI does when it starts. */
  start(resumeToken = `resume-${this.id}`): void {
    this.emit({ type: "session.started", sessionId: this.id, resumeToken, model: null, cliVersion: "1.0.0" });
  }

  /** Writes a whole message and completes the turn. */
  reply(text: string): void {
    const turnId = this.turnId;
    this.emit(
      { type: "message.completed", turnId, messageId: `${turnId}-message`, text, final: true },
      { type: "turn.completed", turnId, status: "completed", usage: null, error: null },
    );
  }

  crash(error: string): void {
    this.emit({ type: "session.ended", reason: "crashed", error });
    this.#over = true;
    this.#resolveClosed();
  }

  async send(message: AgentUserMessage): Promise<string> {
    if (this.sendError) throw this.sendError;
    this.sent.push(message);
    this.#turns += 1;
    this.emit({ type: "turn.started", turnId: this.turnId });
    return this.turnId;
  }

  async respond(approvalId: string, decision: ApprovalDecision): Promise<void> {
    this.answers.push({ approvalId, decision });
    this.emit({ type: "approval.resolved", turnId: this.turnId, approvalId, behavior: decision.behavior });
  }

  async cancelTurn(): Promise<void> {
    this.cancelCalls += 1;
    if (this.confirmsCancel) this.emit({ type: "turn.completed", turnId: this.turnId, status: "cancelled", usage: null, error: null });
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    if (this.#over) return;
    this.#over = true;
    this.emit({ type: "session.ended", reason: "closed", error: null });
    this.#resolveClosed();
  }
}

export interface FakeAgent {
  readonly adapter: AgentAdapter;
  /** Every session started, oldest first. */
  readonly sessions: FakeSession[];
  /** The home of every probe made, oldest first. */
  readonly probed: Array<string | null>;
  /** What the next probes answer. */
  probe: AgentProbe | Error;
  /** Set to make starting a session fail. */
  startError: Error | null;
  /** The newest session; throws when none was started. */
  session(): FakeSession;
}

const SIGNED_IN: AgentProbe = { installed: true, version: "1.2.3", meetsVersionFloor: true, signedIn: true, account: "owner@example.invalid", error: null };

/** `extra` is spread over the adapter: a `description`, say, as a newer `@devroll/harness` adapter carries. */
export function fakeAgent(kind: string, capabilities: Partial<AgentCapabilities> = {}, extra: Readonly<Record<string, unknown>> = {}): FakeAgent {
  const all: AgentCapabilities = { approvals: true, streamingText: true, sessionMcpServers: kind === "claude-code", presetChangeable: false, ...capabilities };
  const agent: FakeAgent = {
    sessions: [],
    probed: [],
    probe: SIGNED_IN,
    startError: null,
    session() {
      const newest = agent.sessions.at(-1);
      if (!newest) throw new Error(`No ${kind} session was started`);
      return newest;
    },
    adapter: {
      kind: kind as AgentAdapter["kind"],
      capabilities: all,
      versionFloor: "1.0.0",
      start(options) {
        if (agent.startError) throw agent.startError;
        const session = new FakeSession(`${kind}-session-${agent.sessions.length + 1}`, all, options);
        agent.sessions.push(session);
        return session;
      },
      async probe({ home }) {
        agent.probed.push(home ?? null);
        if (agent.probe instanceof Error) throw agent.probe;
        return agent.probe;
      },
      ...extra,
    },
  };
  return agent;
}

/** What an adapter of a newer `@devroll/harness` says about itself, here for an agent that is not built in. */
export const LINE_AGENT_DESCRIPTION = {
  displayName: "Line Agent",
  shortName: "Line",
  home: { variable: "LINEAGENT_HOME", hint: "The folder Line Agent keeps its settings and sign-in in.", example: "~/.lineagent-work" },
  executable: "lineagent",
  commands: { install: "npm install -g lineagent", signIn: "lineagent login", update: "lineagent update" },
  models: [{ id: "line-large", label: "Large" }, { id: "line-small", label: "Small" }],
  mcp: "session",
  sessionKeeps: { model: false, permission: true },
  permissions: ["edit", "read-only"],
  versionFloor: "1.2.0",
  usage: { cachedInInput: true, tokens: "turn", cost: "turn" },
  mark: { viewBox: "0 0 24 24", path: "M4 6h16v2H4zM4 11h10v2H4z" },
} as const;

/** A third agent that describes itself. */
export const lineAgent = (): FakeAgent => fakeAgent("line-agent", { sessionMcpServers: true }, { description: LINE_AGENT_DESCRIPTION, versionFloor: "1.2.0" });

/** The harness the tests run on: the adapter is the whole driver. */
export const fakeHarness: AgentHarness = {
  createAgentSession: ({ adapter, ...options }) => adapter.start(options),
  probeAgent: ({ adapter, home, signal }) => adapter.probe({ ...(home === undefined ? {} : { home }), ...(signal ? { signal } : {}) }),
};

export interface TestService {
  readonly service: IterationService;
  readonly claude: FakeAgent;
  readonly codex: FakeAgent;
  readonly events: IterationEvent[];
  readonly errors: unknown[];
  readonly projectRoot: string;
  readonly dataDirectory: string;
  readonly homesFile: string;
  /** Moves the service's clock. */
  advance(ms: number): void;
}

type Overrides = Partial<Omit<IterationServiceOptions, "publish" | "adapters" | "harness">> & {
  readonly git?: boolean;
  /** Agents besides the two every test has, by kind. */
  readonly moreAgents?: Readonly<Record<string, FakeAgent>>;
};

/** A service in temporary directories with two fake agents and a clock that only moves when told to. */
export async function startService(overrides: Overrides = {}): Promise<TestService> {
  const { git: withGit = false, moreAgents = {}, ...options } = overrides;
  const projectRoot = options.projectRoot ?? await temporaryDirectory("project");
  if (withGit) {
    git(projectRoot, "init", "--quiet");
    writeFileSync(join(projectRoot, "README.md"), "# Test project\n");
  }
  const dataDirectory = options.dataDirectory ?? join(projectRoot, ".devroll-test");
  const homesFile = options.homesFile ?? join(await temporaryDirectory("config"), "devroll", "agents.json");
  const claude = fakeAgent("claude-code");
  const codex = fakeAgent("codex");
  const events: IterationEvent[] = [];
  const errors: unknown[] = [];
  let clock = Date.parse("2026-03-01T10:00:00.000Z");
  const service = createIterationService({
    dataDirectory,
    projectRoot,
    homesFile,
    adapters: { "claude-code": claude.adapter, codex: codex.adapter, ...Object.fromEntries(Object.entries(moreAgents).map(([kind, agent]) => [kind, agent.adapter])) },
    harness: fakeHarness,
    // Every event must be one the protocol describes.
    publish: (event) => events.push(iterationEventSchema.parse(JSON.parse(JSON.stringify(event)))),
    onError: (error) => errors.push(error),
    // Each reading is a millisecond later, so the order of writes shows in their timestamps.
    now: () => new Date(clock++),
    idGenerator: countingIds(),
    ...options,
  });
  cleanups.push(() => service.close());
  return { service, claude, codex, events, errors, projectRoot, dataDirectory, homesFile, advance: (ms) => { clock += ms; } };
}

type TestRequest = Omit<RequestInit, "headers"> & { readonly headers?: Record<string, string> };

export interface TestApi {
  readonly daemon: RunningLocalDaemon<LocalDaemonInfo>;
  call(method: "GET" | "POST" | "DELETE", path: string, json?: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Posts a message as the multipart form the protocol describes. */
  post(threadId: string, message: Record<string, unknown>, screenshots?: Blob[]): Promise<{ status: number; body: Record<string, unknown> }>;
  raw(path: string, init?: TestRequest): Promise<Response>;
}

/** Serves the service's routes from a real daemon on a loopback port. */
export async function serve(service: IterationService): Promise<TestApi> {
  const dataDirectory = await temporaryDirectory("daemon");
  const daemon = await startLocalDaemon({
    name: "iteration-test",
    dataDirectory,
    describe: (info) => info,
    readToken: (request) => request.headers.authorization?.replace(/^Bearer /, "") ?? null,
    routes: composeRoutes([service.routes]),
  });
  cleanups.push(() => daemon.close());
  const raw = (path: string, init: TestRequest = {}) =>
    fetch(`${daemon.url}/iteration${path}`, { ...init, headers: { authorization: `Bearer ${daemon.info.token}`, ...init.headers } });
  const answer = async (response: Response) => ({ status: response.status, body: await response.json() as Record<string, unknown> });
  return {
    daemon,
    raw,
    call: async (method, path, json) => answer(await raw(path, {
      method,
      ...(json === undefined ? {} : { body: JSON.stringify(json), headers: { "content-type": "application/json" } }),
    })),
    async post(threadId, message, screenshots = []) {
      const form = new FormData();
      form.append("message", new Blob([JSON.stringify(message)], { type: "application/json" }));
      for (const screenshot of screenshots) form.append("screenshot", screenshot, "screenshot.png");
      return answer(await raw(`/threads/${threadId}/messages`, { method: "POST", body: form }));
    },
  };
}

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The smallest file the service takes for a PNG: the signature, followed by `fill`. */
export function png(fill = "pixels"): Blob {
  return new Blob([PNG_SIGNATURE, fill], { type: "image/png" });
}
