import { randomBytes } from "node:crypto";
import { structuredResult, type McpFnToolDefinition } from "@mcpfn/core";
import { MAX_WAIT_REQUEST_MS, threadStatusSchema, unreadMessages, type Thread } from "@devroll/iteration";
import { z } from "zod";
import type { HandedOver, ThreadsDaemonClient } from "./daemon-client.js";
import { defineTool, toolError, type ToolSet } from "@devroll/tools";

/** `wait_for_thread` timeout bounds, in seconds. */
export const DEFAULT_WAIT_SECONDS = 300;
export const MAX_WAIT_SECONDS = 1800;

const DEFAULT_POLL_MS = 1000;
/** One request of a wait. The daemon knows from it that this agent listens. */
const WAIT_REQUEST_MS = Math.min(20_000, MAX_WAIT_REQUEST_MS);
const CONFIRM_ATTEMPTS = 3;
const MAX_INLINE_IMAGES = 4;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const EXCERPT_LENGTH = 240;

const threadId = z.string().min(1).max(64).describe("Thread id, from list_threads or wait_for_thread.");
const agentName = z.string().min(1).max(100).optional().describe("Your name as the user should see it, such as \"Claude Code\".");

export interface ThreadSummary {
  readonly id: string;
  readonly kind: Thread["kind"];
  readonly title: string;
  readonly status: Thread["status"];
  /** Product data of the anchor, such as the frame the thread is pinned on. */
  readonly surface: Record<string, unknown> | null;
  readonly selector: string | null;
  readonly sourceLocation: { path: string; line: number; column: number } | null;
  readonly choice: Thread["choice"];
  readonly messageCount: number;
  readonly lastMessage: { author: "user" | "agent"; text: string; createdAt: string } | null;
  readonly claimedBy: string | null;
  readonly needsAgent: boolean;
  readonly updatedAt: string;
}

const excerpt = (text: string) => (text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH)}…` : text);

function liveClaim(thread: Thread, now: number): string | null {
  return thread.claim && Date.parse(thread.claim.expiresAt) > now ? thread.claim.by : null;
}

/**
 * True when a thread waits for an external agent and nobody else holds a live claim on it: it is open and the user
 * spoke last, or it has a message that no agent has read yet. A thread the built-in session is answering has status `working`, and its messages are that agent's, so it never matches.
 * Neither does a thread that belongs to the built-in agent.
 */
export function needsAgent(thread: Thread, agent: string | null = null, now = Date.now()): boolean {
  const claimedBy = liveClaim(thread, now);
  return thread.recipient !== "built-in" && (claimedBy === null || claimedBy === agent)
    && ((thread.status === "open" && thread.messages.at(-1)?.author.kind === "user") || unreadMessages(thread).length > 0);
}

export function summariseThread(thread: Thread, now = Date.now()): ThreadSummary {
  const last = thread.messages.at(-1);
  const context = thread.anchor ?? thread.messages.find((message) => message.context)?.context ?? null;
  return {
    id: thread.id,
    kind: thread.kind,
    title: thread.title,
    status: thread.status,
    surface: context?.surface ?? null,
    selector: context?.target?.selector ?? null,
    sourceLocation: context?.target?.sourceLocation ?? null,
    choice: thread.choice,
    messageCount: thread.messages.length,
    lastMessage: last
      ? { author: last.author.kind, text: excerpt(last.text), createdAt: last.createdAt }
      : null,
    claimedBy: liveClaim(thread, now),
    needsAgent: needsAgent(thread, null, now),
    updatedAt: thread.updatedAt,
  };
}

export interface WaitForThreadOptions {
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /** Only this thread. */
  readonly threadId?: string;
  /** Only threads updated after this ISO timestamp. */
  readonly after?: string;
  /** Threads claimed by this name still count as waiting for it. */
  readonly agent?: string | null;
  readonly pollMs?: number;
  /**
   * What earlier waits were handed and could not pass on, because the call was cancelled or the daemon went away.
   * The next wait begins with it. Keep one set for as long as the agent's connection lasts.
   */
  readonly undelivered?: Set<HandedOver>;
}

export interface WaitForThreadResult {
  readonly outcome: "threads" | "timeout";
  readonly threads: readonly Thread[];
  /** The messages handed over with this result, by thread id. Absent with a daemon that is too old to do so. */
  readonly newMessages?: ReadonlyMap<string, readonly string[]>;
}

const cancelled = () => toolError("cancelled", "The wait was cancelled.");

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Tells the daemon that the messages arrived, and returns what is this agent's now. Only then may the agent see
 * them: a message counts as read exactly when it is in the result, and one another agent got is not. What cannot be
 * settled is kept for the next wait, which confirms the same delivery again.
 */
async function receive(client: ThreadsDaemonClient, handed: HandedOver, agent: string, options: WaitForThreadOptions): Promise<WaitForThreadResult> {
  const { deliveryId } = handed;
  const threads: Thread[] = [];
  const newMessages = new Map<string, readonly string[]>();
  if (deliveryId === null) return { outcome: "timeout", threads };
  try {
    for (const { thread, messageIds } of handed.deliveries) {
      for (let attempt = 1; ; attempt += 1) {
        if (options.signal.aborted) throw cancelled();
        try {
          const read = await client.confirmRead(thread.id, { agent, deliveryId, messageIds: [...messageIds] }, options.signal);
          if (read && read.messageIds.length > 0) {
            threads.push(read.thread);
            newMessages.set(thread.id, read.messageIds);
          }
          break;
        } catch (error) {
          // The answer may have been lost after the daemon noted it, so the same confirmation is sent again.
          if (attempt === CONFIRM_ATTEMPTS || (error as { code?: unknown }).code !== "daemon_unavailable") throw error;
          await sleep(200 * attempt, options.signal);
        }
      }
    }
    if (options.signal.aborted) throw cancelled();
  } catch (error) {
    options.undelivered?.add(handed);
    throw options.signal.aborted ? cancelled() : error;
  }
  return { outcome: threads.length > 0 ? "threads" : "timeout", threads, newMessages };
}

/**
 * Waits until the user wrote something that no agent has yet, or the timeout passes. The daemon keeps each message
 * until an agent confirmed it and hands it over once; nothing that arrived before the wait began is missed. It asks
 * at least once, so a timeout of 0 is a poll.
 */
export async function waitForThread(client: ThreadsDaemonClient, options: WaitForThreadOptions): Promise<WaitForThreadResult> {
  const deadline = Date.now() + options.timeoutMs;
  const agent = options.agent ?? "agent";
  const kept = [...options.undelivered ?? []];
  options.undelivered?.clear();
  while (kept.length > 0) {
    const handed = kept.shift() as HandedOver;
    try {
      const received = await receive(client, handed, agent, options);
      if (received.threads.length > 0) {
        for (const later of kept) options.undelivered?.add(later);
        return received;
      }
    } catch (error) {
      for (const later of kept) options.undelivered?.add(later);
      throw error;
    }
  }
  for (;;) {
    const remaining = Math.max(0, deadline - Date.now());
    const handed = await client.waitForMessages({
      agent,
      timeoutMs: Math.min(remaining, WAIT_REQUEST_MS),
      ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
      ...(options.after === undefined ? {} : { after: options.after }),
    }, options.signal).catch((error: unknown) => {
      // Aborting fails the request in flight; that is a cancellation, not a daemon failure.
      throw options.signal.aborted ? cancelled() : error;
    });
    if (handed === null) return waitByListing(client, { ...options, timeoutMs: Math.max(0, deadline - Date.now()) });
    const received = await receive(client, handed, agent, options);
    if (received.threads.length > 0 || Date.now() >= deadline) return received;
    if (options.signal.aborted) throw cancelled();
  }
}

/**
 * The wait with a daemon that is too old to hand messages over: until at least one thread needs an external agent
 * (see {@link needsAgent}), or the timeout passes. The listing decides, so the wait is level-triggered: a thread stays returned until the agent replies, changes its
 * status, or someone else claims it, and nothing that arrived before the wait began is missed. It lists at least once,
 * so a timeout of 0 is a poll.
 */
async function waitByListing(client: ThreadsDaemonClient, options: WaitForThreadOptions): Promise<WaitForThreadResult> {
  const deadline = Date.now() + options.timeoutMs;
  const after = options.after === undefined ? undefined : Date.parse(options.after);
  for (;;) {
    const listed = await client.listThreads(options.signal).catch((error: unknown) => {
      // Aborting fails whichever request was in flight; that is a cancellation, not a daemon failure.
      throw options.signal.aborted ? cancelled() : error;
    });
    const threads = listed.filter((thread) =>
      needsAgent(thread, options.agent ?? null)
      && (options.threadId === undefined || thread.id === options.threadId)
      && (after === undefined || Date.parse(thread.updatedAt) > after));
    if (threads.length > 0) return { outcome: "threads", threads };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { outcome: "timeout", threads: [] };
    await sleep(Math.min(options.pollMs ?? DEFAULT_POLL_MS, remaining), options.signal);
    if (options.signal.aborted) throw cancelled();
  }
}

export interface ThreadToolsOptions {
  readonly client: ThreadsDaemonClient;
  /** The author name of replies and claims when the caller gives none. */
  readonly defaultAgentName?: string;
  /** How often `wait_for_thread` lists while it waits. */
  readonly pollMs?: number;
}

function newMessageId(): string {
  return `m${randomBytes(12).toString("hex")}`;
}

/** The shared thread tools: an external agent reads, claims and answers the threads users start in a product. */
export function threadTools<TContext = undefined>(options: ThreadToolsOptions): ToolSet<TContext> {
  const { client } = options;
  const undelivered = new Set<HandedOver>();
  const nameOf = (given: string | undefined) => given ?? options.defaultAgentName ?? "agent";
  const waitedSummary = (thread: Thread, ids: readonly string[] | undefined) => ({
    ...summariseThread(thread),
    ...(ids ? { newMessages: thread.messages.filter(({ id }) => ids.includes(id)).map(({ id, text, createdAt }) => ({ id, text: excerpt(text), createdAt })) } : {}),
  });
  const result = (thread: Thread) => structuredResult({ thread: summariseThread(thread) });

  const tools: McpFnToolDefinition<TContext>[] = [
    defineTool({
      name: "list_threads",
      description: "List the comment and chat threads of this project, newest first. Use it at the start of a session to see what is waiting (needsAgent: true). Returns one summary per thread: id, status, where it is pinned, and the last message.",
      input: z.object({
        status: threadStatusSchema.optional().describe("Only threads with this status."),
        needsAgent: z.boolean().optional().describe("true: only threads waiting for an external agent."),
      }),
      annotations: { readOnlyHint: true },
      async handler(args) {
        const threads = (await client.listThreads())
          .map((thread) => summariseThread(thread))
          .filter((thread) => (args.status === undefined || thread.status === args.status) && (args.needsAgent === undefined || thread.needsAgent === args.needsAgent))
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
        return structuredResult({ threads });
      },
    }),
    defineTool({
      name: "get_thread",
      description: "Read one thread in full before you work on it: every message with its context (page, element selector, source location, active variants) and the screenshots attached to the latest user message as images.",
      input: z.object({ threadId, agent: agentName }),
      annotations: { readOnlyHint: true },
      async handler(args) {
        const thread = await client.getThread(args.threadId);
        // The resume token belongs to the daemon; undefined fields are left out of the result.
        const visible = { ...thread, resumeToken: undefined };
        const latest = [...thread.messages].reverse().find((message) => message.author.kind === "user" && message.attachments.length > 0);
        const images: ({ type: "image"; data: string; mimeType: string } | { type: "text"; text: string })[] = [];
        for (const attachment of latest?.attachments.slice(0, MAX_INLINE_IMAGES) ?? []) {
          if (attachment.byteLength > MAX_INLINE_IMAGE_BYTES) continue;
          try {
            const bytes = await client.getAttachment(thread.id, attachment.id);
            images.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: attachment.mediaType });
          } catch {
            images.push({ type: "text", text: `The screenshot ${attachment.id} could not be read.` });
          }
        }
        // The agent has these messages now, so a later wait does not bring them again. When this fails, it does.
        const unread = needsAgent(thread, nameOf(args.agent)) ? unreadMessages(thread).map(({ id }) => id) : [];
        if (unread.length > 0) {
          await client.confirmRead(thread.id, { agent: nameOf(args.agent), deliveryId: newMessageId(), messageIds: unread }).catch(() => null);
        }
        return structuredResult({ thread: visible }, [{ type: "text", text: JSON.stringify({ thread: visible }, null, 2) }, ...images]);
      },
    }),
    defineTool({
      name: "reply",
      description: "Post your message in a thread, where the user reads it. Use it to say what you changed, or to ask a question (then set_status needs-info). Keep it short. Returns the updated thread summary.",
      input: z.object({ threadId, text: z.string().min(1).max(20_000).describe("Plain text or Markdown."), agent: agentName }),
      async handler(args) {
        return result(await client.postMessage(args.threadId, {
          text: args.text,
          author: { kind: "agent", name: nameOf(args.agent) },
          runAgent: false,
          clientMessageId: newMessageId(),
        }));
      },
    }),
    defineTool({
      name: "set_status",
      description: "Set a thread's status: working when you start, done when the change is in, needs-info after asking a question, open to hand it back. A thread with a message you have not read stays open. Returns the updated thread summary.",
      input: z.object({ threadId, status: threadStatusSchema }),
      annotations: { idempotentHint: true },
      async handler(args) {
        return result(await client.setStatus(args.threadId, args.status, "agent"));
      },
    }),
    defineTool({
      name: "claim_thread",
      description: "Claim a thread before you work on it, so the built-in agent and other agents leave it alone. The claim expires after ttlSeconds; claim again to extend it. Fails with thread_claimed when someone else holds it. Returns the updated thread summary.",
      input: z.object({ threadId, agent: agentName, ttlSeconds: z.number().int().min(30).max(3600).default(600).describe("How long the claim lasts. Default 600.") }),
      async handler(args) {
        return result(await client.claim(args.threadId, { by: nameOf(args.agent), ttlSeconds: args.ttlSeconds }));
      },
    }),
    defineTool({
      name: "release_thread",
      description: "Give up your claim on a thread, when you are done with it or will not work on it. Returns the updated thread summary.",
      input: z.object({ threadId }),
      annotations: { idempotentHint: true },
      async handler(args) {
        return result(await client.release(args.threadId));
      },
    }),
    defineTool({
      name: "wait_for_thread",
      description: `Wait until the user writes in a thread that needs you, then return those threads with the messages that are new to you (newMessages). Call it in a loop to stay available: handle what it returns (claim_thread, get_thread, change the code, reply, set_status), then wait again. Each message comes once, also one the user adds while you work; list_threads with needsAgent shows what is still unanswered. Returns { outcome: "threads" | "timeout", threads }. Default timeout ${DEFAULT_WAIT_SECONDS} s, at most ${MAX_WAIT_SECONDS} s; 0 polls once.`,
      input: z.object({
        timeoutSeconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(DEFAULT_WAIT_SECONDS),
        threadId: threadId.optional().describe("Wait for this thread only, for example after asking a question in it."),
        after: z.string().datetime().optional().describe("Only threads updated after this time (ISO 8601)."),
        agent: agentName,
      }),
      annotations: { readOnlyHint: true },
      async handler(args, _context, extra) {
        const waited = await waitForThread(client, {
          timeoutMs: args.timeoutSeconds * 1000,
          signal: extra.signal,
          agent: nameOf(args.agent),
          undelivered,
          ...(args.threadId === undefined ? {} : { threadId: args.threadId }),
          ...(args.after === undefined ? {} : { after: args.after }),
          ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
        });
        return structuredResult({ outcome: waited.outcome, threads: waited.threads.map((thread) => waitedSummary(thread, waited.newMessages?.get(thread.id))) });
      },
    }),
  ];
  return { name: "threads", tools };
}
