// Fixtures and a fake daemon for the client and UI tests. Not part of the package's entries.
import type { AgentHomeStatus, Message, MessageContext, Thread, TurnState } from "../protocol.js";
import type { IterationDefaults, IterationTransport } from "./client.js";

export const NOW = "2026-01-05T10:00:00.000Z";

export const CONTEXT: MessageContext = {
  pageUrl: "http://localhost:5173/",
  target: {
    selector: "main > h1", textExcerpt: "Fake title", boundingBox: { x: 0, y: 0, width: 120, height: 40 },
    sourceLocation: { path: "src/App.tsx", line: 12, column: 3 },
  },
  activeVariants: {},
  viewportWidth: 1280,
  surface: null,
};

export function fakeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    schemaVersion: 1, id: "thread-0001", kind: "chat", title: "", status: "open", anchor: null, choice: null, messages: [], agent: null,
    claim: null, lastTurnId: null, createdAt: NOW, updatedAt: NOW, ...overrides,
  };
}

export function fakeMessage(overrides: Partial<Message> = {}): Message {
  return { id: "msg-0001", author: { kind: "user", name: null }, text: "Fake message", createdAt: NOW, context: null, attachments: [], turnId: null, ...overrides };
}

export function fakeHome(overrides: Partial<AgentHomeStatus> = {}): AgentHomeStatus {
  return {
    id: "home-claude", agent: "claude-code", label: "Claude", directory: null, installed: true, version: "2.1.0", meetsVersionFloor: true,
    signedIn: true, account: "dev@example.test", mcpRegistered: true, error: null, ...overrides,
  };
}

export function fakeTurn(overrides: Partial<TurnState> = {}): TurnState {
  return { threadId: "thread-0001", turnId: "turn-0001", status: "running", draftText: "", tools: [], approval: null, startedAt: NOW, ...overrides };
}

export interface FakeCall {
  method: string;
  path: string;
  json?: unknown;
  form?: FormData;
}

export function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ schemaVersion: 1, error: { code, message } }), { status, headers: { "Content-Type": "application/json" } });
}

export interface FakeDaemonData {
  threads?: Thread[];
  turns?: TurnState[];
  homes?: AgentHomeStatus[];
  /** What the daemon says about its agents; left out, it says nothing, as a daemon from before it did. */
  agents?: unknown[];
  defaults?: IterationDefaults;
}

/**
 * A transport that records every request. The four list endpoints answer from `data` (which a test may change);
 * anything else goes to `handler`, whose result is the JSON body unless it is a Response.
 */
export function fakeDaemon(data: FakeDaemonData = {}, handler: (call: FakeCall) => unknown = () => ({})) {
  const calls: FakeCall[] = [];
  const listeners = new Set<(event: unknown) => void>();
  const lists: Readonly<Record<string, () => unknown>> = {
    "GET /threads": () => ({ threads: data.threads ?? [] }),
    "GET /turns": () => ({ turns: data.turns ?? [] }),
    "GET /agent-homes": () => ({ homes: data.homes ?? [], ...(data.agents ? { agents: data.agents } : {}) }),
    "GET /defaults": () => ({ defaults: data.defaults ?? { agent: null } }),
  };
  const transport: IterationTransport = {
    async request(path, init = {}) {
      const call: FakeCall = { method: init.method ?? "GET", path, json: init.json, form: init.form };
      calls.push(call);
      const body = (lists[`${call.method} ${path.replace(/\?.*$/, "")}`] ?? (() => handler(call)))();
      return body instanceof Response ? body : new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    attachmentUrl: async (threadId, attachmentId) => `http://daemon.test/${threadId}/${attachmentId}`,
  };
  return {
    transport,
    calls,
    data,
    emit: (event: unknown): void => listeners.forEach((listener) => listener(event)),
    /** The recorded calls as "METHOD /path" lines. */
    lines: (): string[] => calls.map(({ method, path }) => `${method} ${path}`),
  };
}
