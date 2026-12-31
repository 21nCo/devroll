import {
  announcementResponseSchema,
  bearerAuthorization,
  controlsRequestSchema,
  DAEMON_HOST,
  daemonErrorResponseSchema,
  daemonEndpoints,
  daemonEventSchema,
  daemonPath,
  FEEDBACK_MULTIPART_PARTS,
  feedbackDraftSchema,
  feedbackListResponseSchema,
  feedbackSchema,
  safeParseMessage,
  SCHEMA_VERSION,
  slotListResponseSchema,
  deleteAllFeedbackResponseSchema,
  daemonStatusSchema,
  type DaemonStatus,
  slotReportSchema,
  tokenSchema,
  webSocketProtocols,
  type Announcement,
  type ControlsRequest,
  type DaemonEndpointName,
  type Feedback,
  type FeedbackDraft,
  type FeedbackStatus,
  type PageMessage,
  type SlotReport,
  type SlotState,
} from "@iterbar/core";

/** Where the daemon listens and the token that authorizes this page; see {@link parseDaemonConfig}. */
export interface DaemonConfig {
  /** `http://127.0.0.1:<port>`, with no path, query or fragment. */
  readonly url: string;
  readonly token: string;
}

export type ConnectionStatus =
  | { readonly kind: "unconfigured" }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "connecting" }
  | { readonly kind: "connected" }
  | { readonly kind: "retrying"; readonly message: string }
  | { readonly kind: "unauthorized"; readonly message: string };

/**
 * Validates what the bar was given. The daemon only listens on {@link DAEMON_HOST}, so any other host is refused
 * here rather than sending the token somewhere else.
 */
export function parseDaemonConfig(
  url: string | null | undefined,
  token: string | null | undefined,
): { readonly ok: true; readonly config: DaemonConfig } | { readonly ok: false; readonly status: ConnectionStatus } {
  if (!url && !token) return { ok: false, status: { kind: "unconfigured" } };
  let parsed: URL | null;
  try {
    parsed = new URL(url ?? "");
  } catch {
    parsed = null;
  }
  // The port must be explicit and not 80: `URL` drops `:80`, browsers then omit it from `Host`, and the daemon only
  // answers requests whose `Host` names its port.
  const valid = parsed !== null && parsed.protocol === "http:" && parsed.hostname === DAEMON_HOST && parsed.port !== ""
    && !parsed.username && !parsed.password && parsed.pathname === "/" && !parsed.search && !parsed.hash;
  if (!valid || parsed === null) {
    return { ok: false, status: { kind: "invalid", message: `The daemon URL must be http://${DAEMON_HOST}:<port>.` } };
  }
  if (!tokenSchema.safeParse(token).success) {
    return { ok: false, status: { kind: "invalid", message: "The daemon token must be 64 lowercase hex characters." } };
  }
  return { ok: true, config: { url: parsed.origin, token: token as string } };
}

/** The `reportedAt` of the last slot report any connection on this page made, in epoch milliseconds. */
let lastReportedAt = 0;

/**
 * A `reportedAt` strictly later than every earlier report from this page, even within one millisecond or across a
 * replaced connection. The daemon keeps the last-arriving report on a tie, so two reports that shared a timestamp
 * could leave a superseded one current when they arrive out of order.
 */
function nextReportedAt(): string {
  lastReportedAt = Math.max(Date.now(), lastReportedAt + 1);
  return new Date(lastReportedAt).toISOString();
}

/** Longest a daemon request may take, body included, before it fails like any other transient error. */
export const REQUEST_TIMEOUT_MS = 10_000;

/** Fresh listings requested at once after an incomplete one; later ones wait {@link RETRY_DELAYS_MS} between them. */
export const MAX_RECOVERY_LISTINGS = 2;

/** Reconnect delays in milliseconds; the last one repeats. */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15_000, 30_000];

export interface ConnectionCallbacks {
  onStatus(status: ConnectionStatus): void;
  /**
   * A feedback item from an event, to be merged into what the bar shows. Returns whether the event's copy is current
   * (not older than the one shown), so that it may take precedence over a listing in flight.
   */
  onFeedback(item: Feedback): boolean;
  /** Whether the current daemon records delivery, even when its threads do not carry receipts yet. */
  onDeliverySupport?(supported: boolean): void;
  /** The daemon deleted an item (from this bar or another tab), so the bar stops showing it. */
  onDeleted?(feedbackId: string): void;
  /** A page (this one or another) reported its slots to the daemon. */
  onSlotsReported?(report: SlotReport): void;
  /** The current update announcement (read on each connection, then as it changes), or `null` when there is none. */
  onAnnouncement?(announcement: Announcement | null): void;
  /** The daemon relays an agent's request for this page's dev controls; answer it with {@link DaemonConnection.sendPageMessage}. */
  onControlRequest?(request: ControlsRequest): void;
  /**
   * The daemon's complete feedback listing, which replaces what the bar shows. `touched` holds the ids of items that
   * current events delivered while the listing was in flight; those events may be newer than the listing. Returns
   * `false` when the listing left a thread in view without its latest content, so a fresh listing is requested: at
   * once up to {@link MAX_RECOVERY_LISTINGS} times, then with backoff while the socket stays open.
   */
  onListing(items: readonly Feedback[], touched: ReadonlySet<string>): boolean;
  /**
   * Whether every thread in view has its latest content, as after a complete listing. A fresh listing that waits for
   * its backoff is not requested once events have made it so.
   */
  isComplete(): boolean;
}

class UnauthorizedError extends Error {}

/** A request that got no answer within {@link REQUEST_TIMEOUT_MS}. */
class DeadlineError extends Error {}

/**
 * A request that failed, carrying its message for the user; for an error answer, also its HTTP `status` and the
 * daemon's own `reason` when its body had one.
 */
export class DaemonRequestError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly reason: string | null = null,
    /** Whether the daemon may have stored the comment all the same (no answer, or a failure after its write). */
    readonly mayBeStored = false,
    /** The daemon's error code, when its answer had one. */
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

/** The error for a daemon error answer: its body's message, or a generic one naming the status. */
async function answerError(response: Response): Promise<DaemonRequestError> {
  let reason: string | null = null;
  let code: string | null = null;
  try {
    const body = daemonErrorResponseSchema.safeParse(await response.json());
    if (body.success) {
      reason = body.data.error.message;
      code = body.data.error.code;
    }
  } catch {
    // Not a daemon error body.
  }
  const message = reason === null ? `The daemon answered ${response.status}.` : `The daemon refused it (${response.status}): ${reason}`;
  return new DaemonRequestError(message, response.status, reason, false, code);
}

/**
 * The bar's link to the daemon: the `/events` WebSocket, a `GET /feedback` listing every time the socket opens (so
 * nothing published while it was closed is missed), and `POST /slots` reports. A socket that closes is reopened
 * with backoff, which resets only once a listing succeeds. A `401` stops everything: the token is wrong and retrying
 * will not fix it.
 */
export class DaemonConnection {
  readonly #config: DaemonConfig;
  readonly #callbacks: ConnectionCallbacks;
  readonly #abort = new AbortController();
  #socket: WebSocket | null = null;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #attempt = 0;
  /** Requests a fresh listing after incomplete ones, while the socket it was set for stays open. */
  #relistTimer: ReturnType<typeof setTimeout> | null = null;
  #deliveryRetry: ReturnType<typeof setTimeout> | undefined;
  /** Resends the latest slot report after a transient failure, independently of the socket. */
  #reportRetryTimer: ReturnType<typeof setTimeout> | null = null;
  #reportAttempt = 0;
  #connected = false;
  #stopped = false;
  #pendingReport: { pageUrl: string; slots: readonly SlotState[]; generation: number } | null = null;
  /** Counts {@link reportSlots} calls, so a failed report that something newer superseded is never retried. */
  #reportGeneration = 0;
  /** Ids of current events since the in-flight listing was requested; `null` when no listing is in flight. */
  #touched: Set<string> | null = null;
  /** Counts the socket's update announcements, so an answer to an earlier read never replaces a newer one. */
  #announcementEvents = 0;
  /** A listing was asked for while one was in flight; it runs once that one ends. */
  #listAgain = false;

  constructor(config: DaemonConfig, callbacks: ConnectionCallbacks) {
    this.#config = config;
    this.#callbacks = callbacks;
  }

  start(): void {
    if (this.#stopped || this.#socket || this.#retryTimer) return;
    this.#callbacks.onStatus({ kind: "connecting" });
    this.#open();
  }

  /** Closes the socket, cancels retries and in-flight requests; the connection cannot be restarted. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#connected = false;
    this.#abort.abort();
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#cancelRelist();
    this.#cancelDeliveryRetry();
    this.#cancelReportRetry();
    const socket = this.#socket;
    this.#socket = null;
    socket?.close(1000);
  }

  /**
   * Sends a dev page's message on the `/events` socket: its hello, or an answer to a control request. Returns whether
   * it was handed to an open socket; one sent while the socket is closed is dropped (the page says hello again on the
   * next open, and the daemon ends requests made over a closed socket).
   */
  sendPageMessage(message: PageMessage): boolean {
    const socket = this.#socket;
    if (this.#stopped || !this.#connected || !socket) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Tells the daemon which slots `pageUrl` shows. Only the latest report is kept; it is sent now when connected, or
   * once the connection opens, and resent with backoff until the daemon accepts it or a newer report replaces it. A
   * URL the contract does not accept (such as a `file:` page) is not reported.
   */
  reportSlots(pageUrl: string, slots: readonly SlotState[]): void {
    if (this.#stopped) return;
    this.#reportGeneration += 1;
    this.#pendingReport = { pageUrl, slots, generation: this.#reportGeneration };
    this.#reportAttempt = 0;
    if (this.#connected) this.#flushReport();
  }

  /**
   * Creates a feedback item with `POST /feedback`: the draft, plus the screenshot as a PNG part and the evidence as a
   * JSON part (sent exactly when the draft has an `evidenceWindow`). Resolves with the
   * stored item. A 4xx refusal rejects with the daemon's reason; a 5xx, or no answer at all, rejects saying the comment
   * may already be stored. Never retried for that reason; a `401` stops the connection as everywhere else.
   */
  async sendFeedback(draft: FeedbackDraft, screenshot: Blob | null, evidence: Blob | null = null): Promise<Feedback> {
    if (this.#stopped) throw new DaemonRequestError("The bar is not connected to the daemon.");
    const valid = feedbackDraftSchema.safeParse(draft);
    if (!valid.success) throw new DaemonRequestError("The comment does not match the feedback contract.");
    if ((evidence === null) !== (valid.data.evidenceWindow === null)) {
      throw new DaemonRequestError("The comment's evidence and its window must be sent together.");
    }
    const form = new FormData();
    form.append(FEEDBACK_MULTIPART_PARTS.feedback, JSON.stringify(valid.data));
    if (screenshot) form.append(FEEDBACK_MULTIPART_PARTS.screenshot, screenshot, "screenshot.png");
    if (evidence) form.append(FEEDBACK_MULTIPART_PARTS.evidence, evidence, "evidence.json");
    let response: unknown;
    try {
      response = await this.#request("createFeedback", form);
    } catch (error) {
      throw this.#writeError(error, "comment", "the threads");
    }
    const feedback = feedbackSchema.safeParse(response);
    if (!feedback.success) {
      this.#refreshThreads();
      throw new DaemonRequestError("The daemon accepted the comment, but its answer was not a feedback item. Check the threads before sending it again.", null, null, true);
    }
    return feedback.data;
  }

  /**
   * The stored items of batch `batchId` (`GET /feedback?batchId=`), as they are in the daemon's store now. A daemon from
   * before batches ignores the filter and lists everything, so membership is checked here too. Rejects when the daemon
   * cannot be asked or its answer does not match the contract: the batch's state is then unknown, never empty.
   */
  async batchFeedback(batchId: string): Promise<Feedback[]> {
    if (this.#stopped) throw new DaemonRequestError("The bar is not connected to the daemon.");
    let body: unknown;
    try {
      body = await this.#request("listFeedback", undefined, {}, false, { batchId });
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        this.#reject();
        throw new DaemonRequestError("The daemon rejected the token. Restart the dev server to get a new one.");
      }
      if (error instanceof DaemonRequestError) throw error;
      if (error instanceof DeadlineError) throw new DaemonRequestError(`The daemon did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
      throw new DaemonRequestError(`The daemon did not answer (${(error as Error).message}).`);
    }
    const parsed = safeParseMessage(feedbackListResponseSchema, body, "feedback list");
    if (!parsed.success) throw new DaemonRequestError("The daemon's feedback list did not match the contract.");
    return parsed.data.items.filter((item) => item.batchId === batchId);
  }

  /** Sets an item's status from the inbox (mark done, reopen, archive). Resolves with the updated item. */
  async setStatus(feedbackId: string, status: FeedbackStatus): Promise<Feedback> {
    const response = await this.#userRequest("setStatus", { feedbackId }, JSON.stringify({ schemaVersion: SCHEMA_VERSION, status }));
    const feedback = feedbackSchema.safeParse(response);
    if (!feedback.success) throw new DaemonRequestError("The daemon's answer was not a feedback item.");
    return feedback.data;
  }

  /** Hands an item to the bar's own agent, so no other agent takes it, or gives it back. Resolves with the updated item. */
  async setBarAgent(feedbackId: string, on: boolean): Promise<Feedback> {
    const response = await this.#userRequest("setBarAgent", { feedbackId }, JSON.stringify({ schemaVersion: SCHEMA_VERSION, on }));
    const feedback = feedbackSchema.safeParse(response);
    if (!feedback.success) throw new DaemonRequestError("The daemon's answer was not a feedback item.");
    return feedback.data;
  }

  /**
   * Posts the user's reply on an item from the inbox (`POST /feedback/:feedbackId/replies`); the item keeps its status.
   * Resolves with the updated item.
   */
  async reply(feedbackId: string, text: string): Promise<Feedback> {
    if (this.#stopped) throw new DaemonRequestError("The bar is not connected to the daemon.");
    const body = JSON.stringify({ schemaVersion: SCHEMA_VERSION, author: { kind: "user", name: null }, text });
    let response: unknown;
    try {
      response = await this.#request("reply", body, { feedbackId });
    } catch (error) {
      throw this.#writeError(error, "reply", "the thread");
    }
    const feedback = feedbackSchema.safeParse(response);
    if (!feedback.success) {
      this.#refreshThreads();
      throw new DaemonRequestError("The daemon accepted the reply, but its answer was not a feedback item. Check the thread before sending it again.", null, null, true);
    }
    return feedback.data;
  }

  /**
   * The error for a write (a comment or a reply) whose request failed. A refusal (4xx) stored nothing and is passed on.
   * Otherwise the daemon may have stored it (it stores before steps that can still fail with a 5xx, and before it
   * answers), so the threads are listed again and the error says to check `where` before sending it again, since a
   * second send could file it twice.
   */
  #writeError(error: unknown, what: "comment" | "reply", where: string): DaemonRequestError {
    if (error instanceof UnauthorizedError) {
      this.#reject();
      return new DaemonRequestError("The daemon rejected the token. Restart the dev server to get a new one.");
    }
    const check = `Check ${where} before sending it again.`;
    if (error instanceof DaemonRequestError) {
      if (error.status === null || error.status < 500) return error;
      const why = `The daemon failed (${error.status})${error.reason === null ? "" : `: ${error.reason}`}`;
      this.#refreshThreads();
      return new DaemonRequestError(`${why}, so the ${what} may already be stored. ${check}`, error.status, error.reason, true);
    }
    // A success whose body cannot be read was stored.
    if (error instanceof SyntaxError) {
      this.#refreshThreads();
      return new DaemonRequestError(`The daemon accepted the ${what}, but its answer could not be read. ${check}`, null, null, true);
    }
    // No answer (a lost connection or the deadline): the outcome is unknown.
    let why = `The daemon did not answer (${(error as Error).message})`;
    if (error instanceof DeadlineError) why = `The daemon did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds`;
    if (this.#stopped) why = "The bar was disconnected from the daemon before it answered";
    this.#refreshThreads();
    return new DaemonRequestError(`${why}, so the ${what} may already be stored. ${check}`, null, null, true);
  }

  /**
   * Records that batch `batchId` holds `size` comments on its stored comments (`POST /batches/:batchId/size`): a Send
   * all that ends a batch without posting anything says how many it holds after all. Resolves with the comments changed.
   */
  async setBatchSize(batchId: string, size: number): Promise<Feedback[]> {
    const response = await this.#userRequest("setBatchSize", { batchId }, JSON.stringify({ schemaVersion: SCHEMA_VERSION, size }));
    const items = feedbackSchema.array().safeParse(response);
    if (!items.success) throw new DaemonRequestError("The daemon's answer was not a list of feedback items.");
    return items.data;
  }

  /**
   * Deletes an item and its attachments. An item that is already gone counts as deleted. The request outlives the
   * connection and the page: stopping the connection does not abort it, and it is sent with `keepalive`, so a delete
   * sent as the page goes away or the bar is removed still reaches the daemon.
   */
  async deleteFeedback(feedbackId: string): Promise<void> {
    try {
      await this.#userRequest("deleteFeedback", { feedbackId }, undefined, true);
    } catch (error) {
      if (error instanceof DaemonRequestError && error.status === 404) return;
      throw error;
    }
  }

  /** Deletes every item in the project's store (the settings' "Delete all Iterbar data"); resolves with how many went. */
  async deleteAll(): Promise<{ deleted: number; failed: number; leftover: number }> {
    const parsed = safeParseMessage(deleteAllFeedbackResponseSchema, await this.#userRequest("deleteAllFeedback", {}), "delete all");
    if (!parsed.success) throw new DaemonRequestError("The daemon's answer did not match the contract.");
    return { deleted: parsed.data.deleted, failed: parsed.data.failed, leftover: parsed.data.leftover };
  }

  /** The daemon's process, start time and store folder (`GET /info`). */
  async info(): Promise<DaemonStatus> {
    const parsed = safeParseMessage(daemonStatusSchema, await this.#userRequest("getInfo", {}), "daemon info");
    if (!parsed.success) throw new DaemonRequestError("The daemon's answer did not match the contract.");
    return parsed.data;
  }

  /** Asks the daemon to stop. It answers first; the connection then sees it go. */
  async shutdown(): Promise<void> {
    await this.#userRequest("shutdown", {});
  }

  /** Lists the threads again (now, or once the listing in flight ends), as when a delete left room for older ones. */
  refresh(): void {
    this.#refreshThreads();
  }

  /** The latest slot report of every page the daemon has heard from since it started (`GET /slots`). */
  async listSlots(): Promise<readonly SlotReport[]> {
    if (this.#stopped) throw new DaemonRequestError("The bar is not connected to the daemon.");
    let body: unknown;
    try {
      body = await this.#request("listSlots");
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        this.#reject();
        throw new DaemonRequestError("The daemon rejected the token. Restart the dev server to get a new one.");
      }
      throw error instanceof DaemonRequestError ? error : new DaemonRequestError(`The daemon did not answer (${(error as Error).message}).`);
    }
    const parsed = safeParseMessage(slotListResponseSchema, body, "slot list");
    if (!parsed.success) throw new DaemonRequestError("The daemon's slot list did not match the contract.");
    return parsed.data.pages;
  }

  /** A request the user started from the inbox: refused while stopped, and a `401` stops the connection. */
  async #userRequest(
    endpoint: "setStatus" | "setBarAgent" | "setBatchSize" | "deleteFeedback" | "deleteAllFeedback" | "getInfo" | "shutdown",
    params: Readonly<Record<string, string>>, body?: string, detached = false,
  ): Promise<unknown> {
    if (this.#stopped) throw new DaemonRequestError("The bar is not connected to the daemon.");
    try {
      return await this.#request(endpoint, body, params, detached);
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        this.#reject();
        throw new DaemonRequestError("The daemon rejected the token. Restart the dev server to get a new one.");
      }
      if (error instanceof DaemonRequestError) throw error;
      if (error instanceof DeadlineError) throw new DaemonRequestError(`The daemon did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
      throw new DaemonRequestError(`The daemon did not answer (${(error as Error).message}).`);
    }
  }

  #open(): void {
    let socket: WebSocket;
    try {
      const url = `${this.#config.url.replace(/^http:/, "ws:")}${daemonPath("events")}`;
      socket = new WebSocket(url, webSocketProtocols(this.#config.token));
    } catch (error) {
      this.#retry(`Could not open the event stream: ${(error as Error).message}`);
      return;
    }
    this.#socket = socket;
    let opened = false;
    socket.addEventListener("open", () => {
      if (this.#socket !== socket) return;
      opened = true;
      this.#connected = true;
      this.#callbacks.onStatus({ kind: "connected" });
      void this.#list(socket);
      void this.#readAnnouncement(socket);
      if (this.#callbacks.onDeliverySupport) void this.#readDeliverySupport(socket);
      this.#flushReport();
    });
    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket || typeof event.data !== "string") return;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if ((message as { type?: unknown } | null)?.type === "controls.request") {
        let request: ControlsRequest | undefined;
        try {
          const parsed = safeParseMessage(controlsRequestSchema, message, "control request");
          if (parsed.success) request = parsed.data;
        } catch {
          // Input nested too deeply to validate is ignored like any other malformed request.
        }
        if (request) this.#callbacks.onControlRequest?.(request);
        return;
      }
      const parsed = safeParseMessage(daemonEventSchema, message, "daemon event");
      // Events from another protocol version, or that do not match v1, are ignored rather than half-read.
      if (!parsed.success) return;
      if (parsed.data.type === "feedback.created" || parsed.data.type === "feedback.updated") {
        if (this.#callbacks.onFeedback(parsed.data.feedback)) this.#touched?.add(parsed.data.feedback.id);
      } else if (parsed.data.type === "feedback.deleted") {
        this.#callbacks.onDeleted?.(parsed.data.feedbackId);
      } else if (parsed.data.type === "slots.reported") {
        this.#callbacks.onSlotsReported?.(parsed.data.report);
      } else {
        this.#announcementEvents += 1;
        this.#callbacks.onAnnouncement?.(parsed.data.announcement);
      }
    });
    socket.addEventListener("close", () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#connected = false;
      // The next open lists again.
      this.#cancelRelist();
      this.#cancelDeliveryRetry();
      if (opened) this.#retry("The connection to the daemon was lost.");
      // A refused upgrade looks like any other failure to a page, so ask over HTTP why.
      else void this.#diagnose();
    });
  }

  /** Older daemons answer the same info request without a features list. */
  async #readDeliverySupport(socket: WebSocket, retry = true): Promise<void> {
    try {
      const body = await this.#request("getInfo", undefined, {}, false, { features: "1" });
      const parsed = safeParseMessage(daemonStatusSchema, body, "daemon info");
      if (!parsed.success || this.#socket !== socket) return;
      this.#callbacks.onDeliverySupport?.(parsed.data.features?.includes("delivery") ?? false);
    } catch (error) {
      if (!retry || this.#socket !== socket || error instanceof UnauthorizedError) return;
      if (error instanceof DaemonRequestError && error.status !== null && error.status < 500) return;
      this.#deliveryRetry = setTimeout(() => {
        this.#deliveryRetry = undefined;
        if (this.#socket === socket) void this.#readDeliverySupport(socket, false);
      }, RETRY_DELAYS_MS[0]);
    }
  }

  #cancelDeliveryRetry(): void {
    clearTimeout(this.#deliveryRetry);
    this.#deliveryRetry = undefined;
  }

  /**
   * Reads the announcement made before the socket opened. A failure is left alone: the listing beside it finds a lost
   * daemon or a wrong token, and a daemon from before announcements has none.
   */
  async #readAnnouncement(socket: WebSocket): Promise<void> {
    const events = this.#announcementEvents;
    const body = await this.#request("getAnnouncement").catch(() => null);
    const parsed = safeParseMessage(announcementResponseSchema, body, "announcement");
    if (!parsed.success || this.#socket !== socket || this.#announcementEvents !== events) return;
    this.#callbacks.onAnnouncement?.(parsed.data.announcement);
  }

  /**
   * Lists every feedback item, again when the listing was incomplete: at once {@link MAX_RECOVERY_LISTINGS} times,
   * then with backoff, so a daemon that keeps answering with older copies costs at most one request per backoff
   * delay. A failure closes the socket, so the next open lists again.
   */
  async #list(socket: WebSocket, recoveries = 0): Promise<void> {
    const touched = new Set<string>();
    this.#touched = touched;
    try {
      const body = safeParseMessage(feedbackListResponseSchema, await this.#request("listFeedback"), "feedback list");
      if (!body.success) throw body.error;
      if (this.#socket !== socket) return;
      this.#attempt = 0;
      if (this.#callbacks.onListing(body.data.items, touched)) return;
      if (recoveries < MAX_RECOVERY_LISTINGS) {
        void this.#list(socket, recoveries + 1);
        return;
      }
      const delay = RETRY_DELAYS_MS[Math.min(recoveries - MAX_RECOVERY_LISTINGS, RETRY_DELAYS_MS.length - 1)]!;
      this.#cancelRelist();
      this.#relistTimer = setTimeout(() => {
        this.#relistTimer = null;
        if (!this.#stopped && this.#socket === socket && !this.#callbacks.isComplete()) void this.#list(socket, recoveries + 1);
      }, delay);
    } catch (error) {
      if (this.#stopped || this.#socket !== socket) return;
      if (error instanceof UnauthorizedError) this.#reject();
      else socket.close();
    } finally {
      if (this.#touched === touched) {
        this.#touched = null;
        if (this.#listAgain) this.#refreshThreads();
      }
    }
  }

  /**
   * Lists the threads again, now or once the listing in flight ends: a send whose outcome is unknown may have stored
   * a comment the daemon never announced (it publishes only after its last step), and the user is told to look for it
   * there. A lost connection lists them again when it reopens.
   */
  #refreshThreads(): void {
    const socket = this.#socket;
    this.#listAgain = false;
    if (this.#stopped || !this.#connected || !socket) return;
    if (this.#touched !== null) {
      this.#listAgain = true;
      return;
    }
    // This listing replaces a recovery listing still waiting for its backoff, so only one is ever in flight.
    this.#cancelRelist();
    void this.#list(socket);
  }

  async #diagnose(): Promise<void> {
    try {
      await this.#request("listFeedback");
      this.#retry("The daemon refused the event stream.");
    } catch (error) {
      if (this.#stopped) return;
      if (error instanceof UnauthorizedError) this.#reject();
      else this.#retry(`Cannot reach the daemon at ${this.#config.url}. Is it running, and is this origin registered?`);
    }
  }

  #flushReport(): void {
    const pending = this.#pendingReport;
    if (!pending) return;
    this.#cancelReportRetry();
    this.#pendingReport = null;
    const report = slotReportSchema.safeParse({
      schemaVersion: SCHEMA_VERSION,
      pageUrl: pending.pageUrl,
      reportedAt: nextReportedAt(),
      // Descriptions stay on the page (its own Variants popover shows them); the daemon keeps reports without them.
      slots: pending.slots.map(({ slot, variants, defaultVariant, activeVariant, mounts }) => ({ slot, variants, defaultVariant, activeVariant, mounts })),
    });
    if (!report.success) return;
    this.#request("reportSlots", JSON.stringify(report.data)).then(() => {
      if (pending.generation === this.#reportGeneration) this.#reportAttempt = 0;
    }, (error: unknown) => {
      if (error instanceof UnauthorizedError) {
        this.#reject();
        return;
      }
      // Too large for the daemon: sending it again would fail the same way, so it waits for the slots to change.
      if (error instanceof DaemonRequestError && error.status === 413) return;
      // A report that a newer one has replaced since is dropped; the latest one is resent with backoff, now if the
      // socket is open or else as soon as it opens again.
      if (this.#stopped || this.#pendingReport !== null || pending.generation !== this.#reportGeneration) return;
      this.#pendingReport = pending;
      this.#scheduleReportRetry();
    });
  }

  #scheduleReportRetry(): void {
    if (this.#stopped || this.#reportRetryTimer) return;
    const delay = RETRY_DELAYS_MS[Math.min(this.#reportAttempt, RETRY_DELAYS_MS.length - 1)] ?? 30_000;
    this.#reportAttempt += 1;
    this.#reportRetryTimer = setTimeout(() => {
      this.#reportRetryTimer = null;
      // While disconnected the report stays pending, and the next open sends it.
      if (!this.#stopped && this.#connected) this.#flushReport();
    }, delay);
  }

  #cancelRelist(): void {
    if (this.#relistTimer) clearTimeout(this.#relistTimer);
    this.#relistTimer = null;
  }

  #cancelReportRetry(): void {
    if (this.#reportRetryTimer) clearTimeout(this.#reportRetryTimer);
    this.#reportRetryTimer = null;
  }

  /**
   * Sends a request and resolves with the parsed JSON body, if any (a `204` and a slot report have none).
   * The whole exchange, body included, must finish within {@link REQUEST_TIMEOUT_MS}, so a daemon that stops
   * answering leads to the usual retry instead of a hang. A `FormData` body sets its own multipart content type.
   */
  async #request(
    endpoint: Exclude<DaemonEndpointName, "registerOrigins" | "events" | "getFeedback" | "getAttachment">,
    body?: string | FormData,
    params: Readonly<Record<string, string>> = {},
    /** Sent with `keepalive` and not aborted when the connection stops, so it outlives the bar and the page. */
    detached = false,
    query: Readonly<Record<string, string>> = {},
  ): Promise<unknown> {
    const deadline = new AbortController();
    const cancel = (): void => deadline.abort();
    if (!detached) {
      if (this.#abort.signal.aborted) cancel();
      this.#abort.signal.addEventListener("abort", cancel, { once: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        deadline.abort();
        reject(new DeadlineError("The daemon did not answer in time."));
      }, REQUEST_TIMEOUT_MS);
    });
    /** The status of an error answer, kept once its headers arrive, in case reading its body runs out of time. */
    let refusedStatus: number | null = null;
    const exchange = async (): Promise<unknown> => {
      const headers: Record<string, string> = { authorization: bearerAuthorization(this.#config.token) };
      if (typeof body === "string") headers["content-type"] = "application/json";
      const search = new URLSearchParams(query).toString();
      const response = await fetch(`${this.#config.url}${daemonPath(endpoint, params)}${search ? `?${search}` : ""}`, {
        method: daemonEndpoints[endpoint].method,
        headers,
        body,
        cache: "no-store",
        credentials: "omit",
        signal: deadline.signal,
        ...(detached ? { keepalive: true } : {}),
      });
      if (response.status === 401) throw new UnauthorizedError("unauthorized");
      if (!response.ok) {
        refusedStatus = response.status;
        throw await answerError(response);
      }
      if (response.status === 204 || response.status === 202 || endpoint === "reportSlots") return undefined;
      return await response.json();
    };
    try {
      return await Promise.race([exchange(), timeout]);
    } catch (error) {
      // A refusal (4xx) is definite from its status alone, even when its body never finishes arriving.
      if (error instanceof DeadlineError && refusedStatus !== null && refusedStatus < 500) {
        throw new DaemonRequestError(`The daemon answered ${refusedStatus}.`, refusedStatus);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      this.#abort.signal.removeEventListener("abort", cancel);
    }
  }

  #retry(message: string): void {
    if (this.#stopped || this.#retryTimer) return;
    const delay = RETRY_DELAYS_MS[Math.min(this.#attempt, RETRY_DELAYS_MS.length - 1)] ?? 30_000;
    this.#attempt += 1;
    this.#callbacks.onStatus({ kind: "retrying", message });
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      if (!this.#stopped) this.#open();
    }, delay);
  }

  #reject(): void {
    if (this.#stopped) return;
    this.stop();
    this.#callbacks.onStatus({ kind: "unauthorized", message: "The daemon rejected the token. Restart the dev server to get a new one." });
  }
}
