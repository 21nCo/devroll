import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  iterationEndpoints, threadSchema, type ConfirmReadRequest, type PostMessageRequest, type Thread, type ThreadStatus, type WaitForMessagesRequest,
} from "@devroll/iteration";
import { z } from "zod";
import { toolError } from "@devroll/tools";

/** How long one daemon request may take before the daemon counts as unavailable. */
export const DAEMON_REQUEST_TIMEOUT_MS = 30_000;

const addressSchema = z.object({
  host: z.literal("127.0.0.1"),
  port: z.number().int().min(1).max(65535),
  token: z.string().min(1),
  pid: z.number().int().positive(),
  projectRoot: z.string().optional(),
});
const errorBodySchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

const messageIds = z.array(z.string());
const handedOverSchema = z.object({ deliveryId: z.string().nullable(), deliveries: z.array(z.object({ thread: threadSchema, messageIds })) });
const readSchema = z.object({ thread: threadSchema, messageIds });

export type DaemonAddress = z.infer<typeof addressSchema>;

export interface DaemonClientOptions {
  /** The folder that holds `daemon.json`, such as `<project>/.designplane`. */
  readonly dataDirectory: string;
  readonly projectRoot?: string;
  /** Where the iteration routes are mounted. Defaults to `/iteration`. */
  readonly prefix?: string;
  /** The product's name, for messages: "The Designplane daemon ...". */
  readonly productName?: string;
  /** What to tell the agent when no daemon runs, such as "Ask the user to run `designplane dev`". */
  readonly startHint?: string;
  readonly requestTimeoutMs?: number;
}

export interface DaemonRequestOptions {
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly json?: unknown;
  readonly form?: FormData;
  readonly signal?: AbortSignal;
  /** Overrides the client's request timeout, for calls the daemon answers slowly (a screenshot). */
  readonly timeoutMs?: number;
}

/** Messages the daemon set aside for this caller. They count as read once `confirmRead` said so. */
export interface HandedOver {
  /** Null when nothing came in time. */
  readonly deliveryId: string | null;
  readonly deliveries: readonly { readonly thread: Thread; readonly messageIds: readonly string[] }[];
}

/** The thread calls the shared thread tools need. Implemented over HTTP by {@link createDaemonClient}. */
export interface ThreadsDaemonClient {
  listThreads(signal?: AbortSignal): Promise<Thread[]>;
  getThread(threadId: string, signal?: AbortSignal): Promise<Thread>;
  postMessage(threadId: string, message: PostMessageRequest): Promise<Thread>;
  /** `author` says that an agent sets it: the thread then stays open while a message waits that no agent has yet. */
  setStatus(threadId: string, status: ThreadStatus, author?: "user" | "agent"): Promise<Thread>;
  /** One request that waits for messages. Null from a daemon that is too old to hand messages over. */
  waitForMessages(wait: WaitForMessagesRequest, signal?: AbortSignal): Promise<HandedOver | null>;
  /** Tells the daemon that the agent has these messages, and answers which of them are its own now. Safe to repeat. */
  confirmRead(threadId: string, read: ConfirmReadRequest, signal?: AbortSignal): Promise<{ thread: Thread; messageIds: readonly string[] } | null>;
  claim(threadId: string, claim: { by: string; ttlSeconds: number }): Promise<Thread>;
  release(threadId: string): Promise<Thread>;
  getAttachment(threadId: string, attachmentId: string): Promise<Uint8Array>;
}

export interface DaemonClient extends ThreadsDaemonClient {
  /** The daemon described by `daemon.json`. Fails with `daemon_unavailable` when none can be running. */
  info(): Promise<DaemonAddress>;
  /** Sends a request to a path of the daemon (not under the iteration prefix) and returns the parsed JSON body. */
  request(method: "GET" | "POST" | "DELETE", path: string, options?: DaemonRequestOptions): Promise<unknown>;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Reads `body[key]`, or `body` itself when the daemon answers with the bare value. */
function pick<T>(schema: z.ZodType<T>, body: unknown, key: string): T {
  const keyed = typeof body === "object" && body !== null && key in body ? schema.safeParse((body as Record<string, unknown>)[key]) : undefined;
  if (keyed?.success) return keyed.data;
  const bare = schema.safeParse(body);
  if (bare.success) return bare.data;
  throw toolError("internal", `The daemon's answer has no valid ${key}.`);
}

/**
 * A client of a product's running daemon. It keeps no connection and no address: every call reads `daemon.json`
 * again, because the port and token change each time the daemon starts.
 */
export function createDaemonClient(options: DaemonClientOptions): DaemonClient {
  const file = join(options.dataDirectory, "daemon.json");
  const product = options.productName ?? "local";
  const prefix = options.prefix ?? "/iteration";
  const timeoutMs = options.requestTimeoutMs ?? DAEMON_REQUEST_TIMEOUT_MS;
  const unavailable = (reason: string, cause?: unknown) =>
    toolError("daemon_unavailable", [reason, options.startHint].filter(Boolean).join(" "), cause === undefined ? undefined : { cause: String(cause) });

  async function info(): Promise<DaemonAddress> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      throw unavailable(`No ${product} daemon is running for this project.`);
    }
    let parsed;
    try {
      parsed = addressSchema.safeParse(JSON.parse(text));
    } catch {
      throw unavailable(`The ${product} daemon's daemon.json is not valid JSON.`);
    }
    if (!parsed.success) throw unavailable(`The ${product} daemon's daemon.json is not a daemon description.`);
    if (options.projectRoot !== undefined && (await realpath(options.projectRoot).catch(() => null)) !== parsed.data.projectRoot) {
      throw unavailable(`No ${product} daemon is running for this project.`);
    }
    if (!processExists(parsed.data.pid)) throw unavailable(`The ${product} daemon (pid ${parsed.data.pid}) is no longer running.`);
    return parsed.data;
  }

  async function send(method: string, path: string, request: DaemonRequestOptions = {}): Promise<Response> {
    const address = await info();
    const url = new URL(path, `http://${address.host}:${address.port}`);
    for (const [name, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, value);
    }
    const limit = request.timeoutMs ?? timeoutMs;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${address.token}`, ...(request.json === undefined ? {} : { "content-type": "application/json" }) },
        ...(request.json !== undefined ? { body: JSON.stringify(request.json) } : request.form ? { body: request.form } : {}),
        signal: AbortSignal.any([AbortSignal.timeout(limit), ...(request.signal ? [request.signal] : [])]),
        redirect: "error",
      });
    } catch (error) {
      if (request.signal?.aborted) throw error;
      if ((error as Error | undefined)?.name === "TimeoutError") throw unavailable(`The ${product} daemon did not answer within ${limit} ms.`);
      throw unavailable(`The ${product} daemon at ${address.host}:${address.port} could not be reached.`, error);
    }
    if (response.ok) return response;
    const body = errorBodySchema.safeParse(await response.json().catch(() => null));
    // 401: whatever listens there does not hold the token in daemon.json, so the file is stale.
    if (response.status === 401) throw unavailable(`The ${product} daemon does not accept the token in daemon.json; that file is stale.`);
    if (response.status === 503) throw unavailable(`The ${product} daemon is shutting down.`);
    throw toolError(body.success ? body.data.error.code : "internal", body.success ? body.data.error.message : `The daemon answered HTTP ${response.status}.`);
  }

  async function request(method: "GET" | "POST" | "DELETE", path: string, requestOptions?: DaemonRequestOptions): Promise<unknown> {
    const response = await send(method, path, requestOptions);
    const text = await response.text();
    if (text === "") return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw toolError("internal", "The daemon sent a response that is not valid JSON.");
    }
  }

  type ThreadEndpoint = keyof typeof iterationEndpoints;
  const route = (name: ThreadEndpoint, params: Readonly<Record<string, string>>) => ({
    method: iterationEndpoints[name].method,
    path: prefix + iterationEndpoints[name].path.replace(/:([A-Za-z]+)/g, (_match, key: string) => encodeURIComponent(params[key] ?? "")),
  });
  const thread = async (name: ThreadEndpoint, threadId: string, requestOptions?: DaemonRequestOptions): Promise<Thread> => {
    const { method, path } = route(name, { threadId });
    return pick(threadSchema, await request(method, path, requestOptions), "thread");
  };

  /** Null when the daemon has no such route, or no such thread any more: both answer 404. */
  const unlessUnknown = async <T>(answer: () => Promise<T>): Promise<T | null> => answer().catch((error: unknown) => {
    const { code } = error as { code?: unknown };
    if (code === "not_found" || code === "thread_not_found") return null;
    throw error;
  });

  return {
    info,
    request,
    async listThreads(signal) {
      const { method, path } = route("listThreads", {});
      return pick(z.array(threadSchema), await request(method, path, signal ? { signal } : {}), "threads");
    },
    getThread: (threadId, signal) => thread("getThread", threadId, signal ? { signal } : {}),
    postMessage(threadId, message) {
      const form = new FormData();
      form.append("message", new Blob([JSON.stringify(message)], { type: "application/json" }));
      return thread("postMessage", threadId, { form });
    },
    setStatus: (threadId, status, author) => thread("setStatus", threadId, { json: { status, ...(author ? { author } : {}) } }),
    waitForMessages: (wait, signal) => unlessUnknown(async () => {
      const { method, path } = route("waitForMessages", {});
      return handedOverSchema.parse(await request(method, path, { json: wait, timeoutMs: wait.timeoutMs + timeoutMs, ...(signal ? { signal } : {}) }));
    }),
    confirmRead: (threadId, read, signal) => unlessUnknown(async () => {
      const { method, path } = route("confirmRead", { threadId });
      return readSchema.parse(await request(method, path, { json: read, ...(signal ? { signal } : {}) }));
    }),
    claim: (threadId, claim) => thread("claim", threadId, { json: claim }),
    release: (threadId) => thread("release", threadId),
    async getAttachment(threadId, attachmentId) {
      const { method, path } = route("getAttachment", { threadId, attachmentId });
      return new Uint8Array(await (await send(method, path)).arrayBuffer());
    },
  };
}
