import { randomUUID } from "node:crypto";

import { HarnessError, errorMessage } from "./errors.js";
import { EventQueue } from "./queue.js";
import type { AgentEvent, AgentUsage } from "./types.js";

type TurnStatus = "completed" | "cancelled" | "failed";
type EndReason = "closed" | "cancelled" | "crashed";

/** Turn and lifetime bookkeeping that every adapter's session shares. */
export class SessionCore {
  readonly id = randomUUID();
  readonly events = new EventQueue();
  readonly closed: Promise<void>;

  #resolveClosed: () => void = () => {};
  #turnId: string | null = null;
  #turnWaiters: Array<() => void> = [];
  #ended = false;
  #announced: string | null = null;
  #closing: Promise<void> | null = null;
  #cleanUp: () => void = () => {};

  constructor() {
    this.closed = new Promise((resolve) => { this.#resolveClosed = resolve; });
  }

  get turnId(): string | null { return this.#turnId; }
  get ended(): boolean { return this.#ended; }
  get closing(): boolean { return this.#closing !== null; }

  emit(event: AgentEvent): void {
    if (!this.#ended) this.events.push(event);
  }

  /** Emits `session.started` the first time the CLI names its conversation, and again only if the name changes. */
  announce(sessionId: string, model: string | null, cliVersion: string | null): void {
    if (this.#announced === sessionId) return;
    this.#announced = sessionId;
    this.emit({ type: "session.started", sessionId, resumeToken: sessionId, model, cliVersion });
  }

  beginTurn(): string {
    if (this.#ended || this.#closing) throw new HarnessError("HARNESSFN_SESSION_CLOSED", "The agent session has ended.");
    if (this.#turnId) throw new HarnessError("HARNESSFN_TURN_RUNNING", "A turn is already running in this agent session.");
    this.#turnId = randomUUID();
    this.emit({ type: "turn.started", turnId: this.#turnId });
    return this.#turnId;
  }

  endTurn(status: TurnStatus, usage: AgentUsage | null, error: string | null): void {
    const turnId = this.#turnId;
    if (!turnId) return;
    this.#turnId = null;
    this.emit({ type: "turn.completed", turnId, status, usage, error });
    for (const settle of this.#turnWaiters.splice(0)) settle();
  }

  /** Resolves when no turn is running. */
  turnSettled(): Promise<void> {
    if (!this.#turnId) return Promise.resolve();
    return new Promise((resolve) => { this.#turnWaiters.push(resolve); });
  }

  /** Runs `cleanUp` once when the session ends, whatever ends it. What it throws does not stop the end: its message joins the error of `session.ended`. */
  beforeEnd(cleanUp: () => void): void { this.#cleanUp = cleanUp; }

  end(reason: EndReason, error: string | null): void {
    if (this.#ended) return;
    let failure = error;
    try { this.#cleanUp(); }
    catch (leftover) { failure = error === null ? errorMessage(leftover) : `${error} ${errorMessage(leftover)}`; }
    this.endTurn(reason === "crashed" ? "failed" : "cancelled", null, error);
    this.emit({ type: "session.ended", reason, error: failure });
    this.#ended = true;
    this.events.end();
    this.#resolveClosed();
  }

  /** Runs `stopAll` once, then ends the session. Later calls return the first call's promise. */
  close(reason: EndReason, stopAll: () => Promise<unknown>): Promise<void> {
    return this.#closing ??= (async () => {
      let failure: unknown = null;
      try { await stopAll(); }
      catch (error) { failure = error; }
      this.end(reason, failure === null ? null : errorMessage(failure));
      if (failure !== null) throw failure;
    })();
  }

  /** Closes the session as cancelled when `signal` aborts. Returns false if it already has. */
  bindSignal(signal: AbortSignal | undefined, stopAll: () => Promise<unknown>): boolean {
    if (signal?.aborted) {
      this.end("cancelled", null);
      return false;
    }
    signal?.addEventListener("abort", () => { void this.close("cancelled", stopAll).catch(() => { /* reported by session.ended */ }); }, { once: true });
    return true;
  }
}
