// @vitest-environment jsdom
import { AGENT_FEATURE, SCHEMA_VERSION, daemonPath } from "@iterbar/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DevrollChat } from "@devroll/iteration/ui";
import { AGENT_EVENTS_PATH, AGENT_PREFIX, BarAgent, framedByAnotherSite } from "./agent.js";
import { feedback, thread } from "./agent-test-helpers.js";

const DAEMON_URL = "http://127.0.0.1:4555";
const CONFIG = { url: DAEMON_URL, token: "0".repeat(64) };

/** What the bar did, in order: `socket <url>` for an event stream it opened, `request <path>` for a request. */
let did: string[];
let sockets: FakeSocket[];
/** What the daemon answers to a request for the agent's state. */
let listing: (path: string) => Promise<Response>;

class FakeSocket extends EventTarget {
  closed = false;

  constructor(readonly url: string) {
    super();
    did.push(`socket ${new URL(url).pathname}`);
    sockets.push(this);
  }

  close(): void {
    this.closed = true;
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const unavailable = () => Promise.resolve(json({ error: { code: "internal", message: "The daemon is not ready." } }, 503));
const listings = () => did.filter((entry) => entry.startsWith(`request ${AGENT_PREFIX}/`));

beforeEach(() => {
  did = [];
  sockets = [];
  listing = unavailable;
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", (input: string) => {
    const { pathname } = new URL(input);
    did.push(`request ${pathname}`);
    if (pathname === daemonPath("getInfo")) {
      return Promise.resolve(json({
        schemaVersion: SCHEMA_VERSION, pid: 4555, startedAt: "2026-01-01T00:00:00.000Z", projectRoot: "/fake/project",
        feedbackDirectory: "/fake/project/.iterbar", features: [AGENT_FEATURE],
      }));
    }
    return listing(pathname);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function started(): Promise<BarAgent> {
  const agent = new BarAgent();
  agent.connect(CONFIG);
  agent.use();
  await vi.waitFor(() => expect(agent.started).toBe(true));
  return agent;
}

describe("the bar's event stream of the built-in agent", () => {
  it("is opened before the agent's state is first asked for", async () => {
    // The listing never answers: the stream does not wait for it.
    listing = () => new Promise<Response>(() => {});
    const agent = await started();

    expect(did[0]).toBe(`request ${daemonPath("getInfo")}`);
    expect(did[1]).toBe(`socket ${AGENT_EVENTS_PATH}`);
    expect(listings().length).toBeGreaterThan(0);
    expect(did.indexOf(`socket ${AGENT_EVENTS_PATH}`)).toBeLessThan(did.indexOf(listings()[0]!));
    agent.stop();
  });

  it("stays the one stream when a listing fails and is asked for again", async () => {
    const agent = await started();
    await vi.waitFor(() => expect(agent.problem).not.toBeNull());
    expect(sockets).toHaveLength(1);

    const before = listings().length;
    agent.use();
    expect(listings().length).toBeGreaterThan(before);
    expect(sockets).toHaveLength(1);

    agent.stop();
    expect(sockets[0]!.closed).toBe(true);
  });

  it("asks for the state again once the stream is open, for what happened before that", async () => {
    const agent = await started();
    const before = listings().length;
    sockets[0]!.dispatchEvent(new Event("open"));
    expect(listings().length).toBeGreaterThan(before);
    agent.stop();
  });

  it("is not opened for a daemon that runs no agent", async () => {
    vi.stubGlobal("fetch", (input: string) => {
      did.push(`request ${new URL(input).pathname}`);
      return Promise.resolve(json({
        schemaVersion: SCHEMA_VERSION, pid: 4555, startedAt: "2026-01-01T00:00:00.000Z", projectRoot: "/fake/project",
        feedbackDirectory: "/fake/project/.iterbar",
      }));
    });
    const agent = new BarAgent();
    agent.connect(CONFIG);
    agent.use();
    await vi.waitFor(() => expect(agent.missing).toBe(true));

    expect(did).toEqual([`request ${daemonPath("getInfo")}`]);
    expect(sockets).toHaveLength(0);
  });
});

describe("the built-in agent on a page another site shows", () => {
  const page = (origin: string, parent?: unknown) => {
    const made: Record<string, unknown> = { location: { origin } };
    made.parent = parent ?? made;
    return made as unknown as Window;
  };
  /** What a page of another origin lets its frames see. */
  const foreign = (parent?: unknown) => {
    const made: Record<string, unknown> = { get location() { throw new DOMException("Blocked", "SecurityError"); } };
    made.parent = parent ?? made;
    return made as unknown as Window;
  };

  it("tells such a page from one opened on its own or framed by its own site", () => {
    const own = "http://localhost:5173";
    expect(framedByAnotherSite(page(own))).toBe(false);
    expect(framedByAnotherSite(page(own, page(own)))).toBe(false);
    expect(framedByAnotherSite(page(own, page("http://localhost:9000")))).toBe(true);
    expect(framedByAnotherSite(page(own, foreign()))).toBe(true);
    // Also when the outermost page is the project's own again.
    expect(framedByAnotherSite(page(own, foreign(page(own))))).toBe(true);
  });

  it("is not offered, and the daemon is asked for nothing", () => {
    vi.stubGlobal("parent", foreign());
    const agent = new BarAgent();
    agent.connect(CONFIG);
    agent.use();
    expect(agent.presence).toBe("absent");
    expect(did).toEqual([]);
  });
});

describe("the chat of a comment", () => {
  const state = (threads: unknown[]) => (path: string) => Promise.resolve(json(
    path.endsWith("/threads") ? { threads } : path.endsWith("/turns") ? { turns: [] } : path.endsWith("/agent-homes") ? { homes: [] } : { defaults: { agent: null } }));

  it("shows the conversation the comment has once the threads are listed, and keeps what was typed until then", async () => {
    let list: () => void = () => undefined;
    const listed = new Promise<void>((resolve) => { list = resolve; });
    const answer = state([thread("thread-1", "fb_0123456789", ["The heading is larger now."])]);
    listing = (path) => listed.then(() => answer(path));
    const agent = await started();
    const chat = agent.chat(feedback()) as DevrollChat;
    document.body.append(chat);
    const text = chat.shadowRoot!.querySelector<HTMLTextAreaElement>('[data-role="text"]')!;
    text.value = "And bolder";
    text.dispatchEvent(new Event("input"));
    expect(chat.threadId).toBeNull();
    list();
    await vi.waitFor(() => expect(chat.threadId).toBe("thread-1"));
    expect(text.value).toBe("And bolder");
    chat.remove();
    agent.stop();
  });

  it("offers no send without the agent, which no other agent would read", async () => {
    listing = state([]);
    const agent = await started();
    const chat = agent.chat(feedback()) as DevrollChat;
    document.body.append(chat);
    expect(chat.shadowRoot!.querySelector<HTMLElement>('[data-role="send-menu"]')!.hidden).toBe(true);
    const general = agent.element.querySelector<DevrollChat>('[data-role="general-chat"]')!;
    document.body.append(agent.element);
    expect(general.shadowRoot!.querySelector<HTMLElement>('[data-role="send-menu"]')!.hidden).toBe(true);
    agent.element.remove();
    chat.remove();
    agent.stop();
  });
});
