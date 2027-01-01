import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { structuredResult } from "@mcpfn/core";
import type { Thread } from "@devroll/iteration";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createToolHost, defineTool, toolError } from "@devroll/tools";
import { createDaemonClient } from "./daemon-client.js";
import { needsAgent, threadTools, waitForThread } from "./thread-tools.js";

const TOKEN = "test-token-not-a-secret";
const NOW = "2026-01-01T00:00:00.000Z";

function thread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    schemaVersion: 1, id, kind: "comment", title: `Thread ${id}`, status: "open", anchor: null, choice: null,
    messages: [{ id: `${id}-m1`, author: { kind: "user", name: null }, text: "Make the heading larger", createdAt: NOW, context: null, attachments: [], turnId: null }],
    agent: null, claim: null, lastTurnId: null, createdAt: NOW, updatedAt: NOW,
    ...overrides,
  };
}

interface Recorded {
  method: string;
  path: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: string;
}

/** A stand-in for the iteration routes of a daemon, holding threads in memory. */
class FakeDaemon {
  readonly threads = new Map<string, Thread>();
  readonly requests: Recorded[] = [];
  #server: Server | undefined;
  directory = "";

  async start(): Promise<void> {
    this.directory = await mkdtemp(join(tmpdir(), "devroll-tools-"));
    this.#server = createServer((request, response) => void this.#handle(request).then(({ status, body }) => {
      response.writeHead(status, { "content-type": typeof body === "string" ? "image/png" : "application/json" });
      response.end(typeof body === "string" ? Buffer.from(body, "base64") : JSON.stringify(body));
    }));
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    await this.publish(process.pid);
  }

  async publish(pid: number, token = TOKEN): Promise<void> {
    const { port } = this.#server?.address() as AddressInfo;
    await writeFile(join(this.directory, "daemon.json"), JSON.stringify({ host: "127.0.0.1", port, token, pid, startedAt: NOW }));
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()) ?? resolve());
    await rm(this.directory, { recursive: true, force: true });
  }

  async #handle(request: IncomingMessage): Promise<{ status: number; body: unknown }> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const path = request.url ?? "";
    this.requests.push({ method: request.method ?? "", path, authorization: request.headers.authorization, contentType: request.headers["content-type"], body });
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return { status: 401, body: { error: { code: "unauthorized", message: "A valid daemon token is required" } } };
    if (path === "/iteration/threads" && request.method === "GET") return { status: 200, body: { threads: [...this.threads.values()] } };
    const match = /^\/iteration\/threads\/([^/]+)(\/[a-z]+)?(?:\/([^/]+))?$/.exec(path);
    const found = match ? this.threads.get(decodeURIComponent(match[1] as string)) : undefined;
    if (!match || !found) return { status: 404, body: { error: { code: "thread_not_found", message: "No such thread" } } };
    const update = (changes: Partial<Thread>) => {
      const next = { ...found, ...changes };
      this.threads.set(found.id, next);
      return { status: 200, body: { thread: next } };
    };
    switch (`${request.method} ${match[2] ?? ""}`) {
      case "GET ":
        return { status: 200, body: found };
      case "GET /attachments":
        return { status: 200, body: "iVBORw0KGgo=" };
      case "POST /messages": {
        const message = JSON.parse(/\{.*\}/s.exec(body)?.[0] ?? "{}") as { text: string; author: Thread["messages"][number]["author"]; clientMessageId: string };
        return update({ messages: [...found.messages, { id: message.clientMessageId, author: message.author, text: message.text, createdAt: NOW, context: null, attachments: [], turnId: null }] });
      }
      case "POST /status":
        return update({ status: (JSON.parse(body) as { status: Thread["status"] }).status });
      case "POST /claim": {
        if (found.claim) return { status: 409, body: { error: { code: "thread_claimed", message: `Claimed by ${found.claim.by}` } } };
        const claim = JSON.parse(body) as { by: string; ttlSeconds: number };
        return update({ claim: { by: claim.by, expiresAt: new Date(Date.now() + claim.ttlSeconds * 1000).toISOString() } });
      }
      case "DELETE /claim":
        return update({ claim: null });
      default:
        return { status: 404, body: { error: { code: "not_found", message: "Not found" } } };
    }
  }
}

const daemon = new FakeDaemon();

beforeEach(async () => {
  daemon.threads.clear();
  daemon.requests.length = 0;
  await daemon.start();
});

afterEach(async () => {
  await daemon.stop();
});

function host() {
  const client = createDaemonClient({ dataDirectory: daemon.directory, productName: "Example", startHint: "Run `example dev`." });
  return createToolHost<undefined>({
    info: { name: "example", version: "0.0.0", instructions: "Example tools." },
    toolSets: [threadTools({ client, defaultAgentName: "Test agent", pollMs: 10 })],
    context: () => undefined,
  });
}

function structured(result: Awaited<ReturnType<ReturnType<typeof host>["call"]>>): Record<string, unknown> {
  return result.structuredContent as Record<string, unknown>;
}

describe("defineTool and createToolHost", () => {
  const echo = defineTool({
    name: "echo",
    description: "Repeats text.",
    input: z.object({ text: z.string().min(1), times: z.number().int().default(1) }),
    handler: (args, context: { prefix: string }) => structuredResult({ text: `${context.prefix}${args.text.repeat(args.times)}` }),
  });

  it("publishes a JSON Schema and applies zod defaults before the handler", async () => {
    expect(echo.inputSchema).toMatchObject({ type: "object", required: ["text"], properties: { text: { type: "string" }, times: { type: "integer" } } });
    expect(echo.inputSchema).not.toHaveProperty("$schema");
    const tools = createToolHost({ info: { name: "t", version: "0", instructions: "" }, toolSets: [{ name: "demo", tools: [echo] }], context: () => ({ prefix: "> " }) });
    expect(tools.registry.listTools().map((tool) => tool.name)).toEqual(["echo"]);
    expect((await tools.call("echo", { text: "a" })).structuredContent).toEqual({ text: "> a" });
    expect((await tools.call("echo", { text: "a", times: 3 })).structuredContent).toEqual({ text: "> aaa" });
  });

  it("returns failures as error results", async () => {
    const failing = defineTool({ name: "fail", description: "Fails.", input: z.object({}), handler: () => { throw toolError("nope", "It did not work"); } });
    const tools = createToolHost<undefined>({ info: { name: "t", version: "0", instructions: "" }, toolSets: [{ name: "demo", tools: [failing] }], context: () => undefined });
    expect(await tools.call("fail", {})).toMatchObject({ isError: true, structuredContent: { ok: false, error: { code: "nope", message: "It did not work" } } });
    expect((await tools.call("missing", {})).isError).toBe(true);
    const bad = createToolHost({ info: { name: "t", version: "0", instructions: "" }, toolSets: [{ name: "demo", tools: [echo] }], context: () => ({ prefix: "" }) });
    expect((await bad.call("echo", { text: 5 })).isError).toBe(true);
  });

  it("refuses two tool sets that define the same tool and a schema that is not an object", () => {
    expect(() => createToolHost({ info: { name: "t", version: "0", instructions: "" }, toolSets: [{ name: "a", tools: [echo] }, { name: "b", tools: [echo] }], context: () => ({ prefix: "" }) })).toThrow(/both a and b/);
    expect(() => defineTool({ name: "bad", description: "", input: z.string(), handler: () => structuredResult({}) })).toThrow(/object input schema/);
  });
});

describe("the daemon client", () => {
  it("reads daemon.json on every call and sends the token", async () => {
    daemon.threads.set("thread-1", thread("thread-1"));
    const client = createDaemonClient({ dataDirectory: daemon.directory });
    expect((await client.listThreads()).map((item) => item.id)).toEqual(["thread-1"]);
    expect(daemon.requests[0]).toMatchObject({ method: "GET", path: "/iteration/threads", authorization: `Bearer ${TOKEN}` });
    await daemon.publish(process.pid, "another-token");
    await expect(client.listThreads()).rejects.toMatchObject({ code: "daemon_unavailable" });
  });

  it("reports a missing, broken or dead daemon as daemon_unavailable with the hint", async () => {
    const client = createDaemonClient({ dataDirectory: join(daemon.directory, "missing"), productName: "Example", startHint: "Run `example dev`." });
    await expect(client.listThreads()).rejects.toMatchObject({ code: "daemon_unavailable", message: "No Example daemon is running for this project. Run `example dev`." });
    const here = createDaemonClient({ dataDirectory: daemon.directory });
    await writeFile(join(daemon.directory, "daemon.json"), "{");
    await expect(here.info()).rejects.toMatchObject({ code: "daemon_unavailable" });
    await daemon.publish(2 ** 22 + 4321);
    await expect(here.info()).rejects.toMatchObject({ code: "daemon_unavailable" });
  });

  it("passes the daemon's error code through", async () => {
    const client = createDaemonClient({ dataDirectory: daemon.directory });
    await expect(client.getThread("nope-thread")).rejects.toMatchObject({ code: "thread_not_found", message: "No such thread" });
  });
});

describe("the thread tools", () => {
  it("lists summaries, newest first, with filters", async () => {
    daemon.threads.set("thread-1", thread("thread-1", { updatedAt: "2026-01-01T00:00:01.000Z" }));
    daemon.threads.set("thread-2", thread("thread-2", { status: "done", updatedAt: "2026-01-01T00:00:02.000Z" }));
    const tools = host();
    const all = structured(await tools.call("list_threads", {})).threads as { id: string; needsAgent: boolean }[];
    expect(all.map((item) => [item.id, item.needsAgent])).toEqual([["thread-2", false], ["thread-1", true]]);
    const waiting = structured(await tools.call("list_threads", { needsAgent: true })).threads as { id: string }[];
    expect(waiting.map((item) => item.id)).toEqual(["thread-1"]);
    const done = structured(await tools.call("list_threads", { status: "done" })).threads as { id: string }[];
    expect(done.map((item) => item.id)).toEqual(["thread-2"]);
  });

  it("reads a thread with the latest user screenshots and without the resume token", async () => {
    const base = thread("thread-1");
    daemon.threads.set("thread-1", { ...base, resumeToken: "server-side-only", messages: [{ ...base.messages[0]!, attachments: [{ id: "attach-1", kind: "screenshot", mediaType: "image/png", byteLength: 8, sha256: "a".repeat(64) }] }] });
    const result = await host().call("get_thread", { threadId: "thread-1" });
    expect(JSON.stringify(result)).not.toContain("server-side-only");
    expect(result.content.map((block) => block.type)).toEqual(["text", "image"]);
    expect(daemon.requests.slice(-2).map(({ path }) => path)).toEqual(["/iteration/threads/thread-1/attachments/attach-1", "/iteration/threads/thread-1/read"]);
  });

  it("gives the thread without a screenshot that cannot be read, and notes the messages as read only after that", async () => {
    const base = thread("thread-1");
    daemon.threads.set("thread-1", { ...base, messages: [{ ...base.messages[0]!, attachments: [{ id: "attach-1", kind: "screenshot", mediaType: "image/png", byteLength: 8, sha256: "a".repeat(64) }] }] });
    const order: string[] = [];
    const client = createDaemonClient({ dataDirectory: daemon.directory });
    const tools = createToolHost({ info: { name: "t", version: "0", instructions: "" }, context: () => undefined, toolSets: [threadTools({ client: {
      ...client,
      getAttachment: async () => { order.push("screenshot"); throw toolError("not_found", "The file is gone"); },
      confirmRead: async () => { order.push("read"); return null; },
    } })] });
    const result = await tools.call("get_thread", { threadId: "thread-1" });
    expect(JSON.stringify(result.content)).toContain("Make the heading larger");
    expect(result.content.at(-1)).toMatchObject({ type: "text", text: expect.stringContaining("attach-1") });
    expect(order).toEqual(["screenshot", "read"]);
  });

  it("replies as an agent without starting the built-in agent", async () => {
    daemon.threads.set("thread-1", thread("thread-1"));
    const result = structured(await host().call("reply", { threadId: "thread-1", text: "Done: the heading is larger." }));
    expect(result.thread).toMatchObject({ messageCount: 2, lastMessage: { author: "agent", text: "Done: the heading is larger." }, needsAgent: false });
    const sent = daemon.requests.at(-1);
    expect(sent?.contentType).toMatch(/^multipart\/form-data/);
    expect(sent?.body).toContain('"runAgent":false');
    expect(sent?.body).toContain('"author":{"kind":"agent","name":"Test agent"}');
    expect(sent?.body).toMatch(/"clientMessageId":"m[a-f0-9]{24}"/);
  });

  it("sets status, claims and releases", async () => {
    daemon.threads.set("thread-1", thread("thread-1"));
    const tools = host();
    expect(structured(await tools.call("set_status", { threadId: "thread-1", status: "working" })).thread).toMatchObject({ status: "working" });
    expect(structured(await tools.call("claim_thread", { threadId: "thread-1", agent: "Codex" })).thread).toMatchObject({ claimedBy: "Codex" });
    expect(JSON.parse(daemon.requests.at(-1)?.body ?? "{}")).toEqual({ by: "Codex", ttlSeconds: 600 });
    expect(await tools.call("claim_thread", { threadId: "thread-1" })).toMatchObject({ isError: true, structuredContent: { error: { code: "thread_claimed" } } });
    expect(structured(await tools.call("release_thread", { threadId: "thread-1" })).thread).toMatchObject({ claimedBy: null });
    expect((await tools.call("set_status", { threadId: "thread-1", status: "finished" })).isError).toBe(true);
  });

  it("says which threads need an agent", () => {
    const now = Date.parse(NOW);
    const later = new Date(now + 60_000).toISOString();
    expect(needsAgent(thread("thread-1"), null, now)).toBe(true);
    expect(needsAgent(thread("thread-1", { status: "working" }), null, now)).toBe(false);
    expect(needsAgent(thread("thread-1", { messages: [] }), null, now)).toBe(false);
    expect(needsAgent(thread("thread-1", { claim: { by: "Other", expiresAt: later } }), "Me", now)).toBe(false);
    expect(needsAgent(thread("thread-1", { claim: { by: "Me", expiresAt: later } }), "Me", now)).toBe(true);
    expect(needsAgent(thread("thread-1", { claim: { by: "Other", expiresAt: NOW } }), "Me", now + 1)).toBe(true);
  });

  it("waits until a thread needs an agent, and times out otherwise", async () => {
    const tools = host();
    expect(structured(await tools.call("wait_for_thread", { timeoutSeconds: 0 }))).toEqual({ outcome: "timeout", threads: [] });
    const pending = tools.call("wait_for_thread", { timeoutSeconds: 5 });
    setTimeout(() => daemon.threads.set("thread-9", thread("thread-9")), 40);
    const result = structured(await pending);
    expect(result.outcome).toBe("threads");
    expect((result.threads as { id: string }[]).map((item) => item.id)).toEqual(["thread-9"]);
    expect(structured(await tools.call("wait_for_thread", { timeoutSeconds: 0, threadId: "thread-1" })).outcome).toBe("timeout");
    expect(structured(await tools.call("wait_for_thread", { timeoutSeconds: 0, after: "2027-01-01T00:00:00.000Z" })).outcome).toBe("timeout");
  });

  it("ends a wait when its call is cancelled", async () => {
    const client = createDaemonClient({ dataDirectory: daemon.directory });
    const controller = new AbortController();
    const waiting = waitForThread(client, { timeoutMs: 5000, signal: controller.signal, pollMs: 10 });
    setTimeout(() => controller.abort(), 30);
    await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
  });
});
