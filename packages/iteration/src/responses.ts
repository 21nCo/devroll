/**
 * Bodies of successful responses, by endpoint. Types only: every body also carries `schemaVersion`, and every
 * thread in one is without its `resumeToken`.
 */
import type { AgentDescription, AgentHomeStatus, IterationDefaults, Message, OutsideAgent, Thread, TurnState } from "./protocol.js";

interface Versioned {
  readonly schemaVersion: number;
}

/** A thread file that could not be read; it is left out of the list instead of failing it. */
export interface CorruptThread {
  readonly threadId: string;
  readonly message: string;
}

/** `listThreads`: newest `updatedAt` first. */
export interface ThreadListResponse extends Versioned {
  readonly threads: Thread[];
  readonly corrupt: CorruptThread[];
}

/** `createThread` (201), `getThread`, `setStatus`, `setAgent`, `claim`, `release`. */
export interface ThreadResponse extends Versioned {
  readonly thread: Thread;
}

/** `deleteThread`. */
export interface ThreadDeletedResponse extends Versioned {
  readonly threadId: string;
}

/** `postMessage` (201, or 200 for a repeated `clientMessageId`). `turn` is the turn the message started, if any. */
export interface MessagePostedResponse extends ThreadResponse {
  readonly message: Message;
  readonly turn: TurnState | null;
}

/** `cancelTurn` and `respondApproval`. */
export interface TurnResponse extends Versioned {
  readonly turn: TurnState;
}

/**
 * `undoTurn`: `restored` lists the repository paths that were put back or removed. The thread ends with a message
 * that says the same in words.
 */
export interface TurnUndoneResponse extends ThreadResponse {
  readonly restored: string[];
  /** Paths the turn changed that were left alone, because they were changed again since. */
  readonly skipped?: string[];
  /**
   * Paths left alone because they changed during the turn in a way the agent's own tools did not report, or while
   * another agent's turn ran: the change may be somebody else's. They are put back by an undo that sends `ambiguous: true`.
   */
  readonly ambiguous?: string[];
  /** True when the whole project folder was put back: the checkpoint had no record of the turn's end. */
  readonly wholeFolder?: boolean;
  /**
   * False when the turn can still be undone: nothing could be put back, or something waits for the caller to
   * confirm it.
   */
  readonly undone?: boolean;
  /**
   * Set when nothing was changed because the undo would put the whole project folder back, changes made since
   * the turn included. It happens once the request is sent again with `wholeFolder: true`.
   */
  readonly needsConfirmation?: "whole-folder";
}

/** `listTurns`: the turns that are running now. */
export interface TurnListResponse extends Versioned {
  readonly turns: TurnState[];
}

/** `listAgentHomes`: every agent's default home first. `?refresh=1` runs the probes again. */
export interface AgentHomeListResponse extends Versioned {
  readonly homes: AgentHomeStatus[];
  /** The agents this daemon can run, built-in ones first. Absent from a daemon that does not say. */
  readonly agents?: AgentDescription[];
}

/** `addAgentHome` (201), `updateAgentHome`, `registerMcp`. */
export interface AgentHomeResponse extends Versioned {
  readonly home: AgentHomeStatus;
}

/** `removeAgentHome`. */
export interface AgentHomeRemovedResponse extends Versioned {
  readonly homeId: string;
}

/** `getDefaults` and `setDefaults`. */
export interface DefaultsResponse extends Versioned {
  readonly defaults: IterationDefaults;
}

/** `waitForMessages`. Every message in it has to be confirmed with `confirmRead` soon, or it goes out again. */
export interface WaitForMessagesResponse extends Versioned {
  /** Null when nothing came in time. */
  readonly deliveryId: string | null;
  /** The thread that has waited longest first. */
  readonly deliveries: readonly { readonly thread: Thread; readonly messageIds: readonly string[] }[];
}

/** `confirmRead`: the messages this agent has now. One that another agent has is not among them. */
export interface ReadConfirmedResponse extends ThreadResponse {
  readonly messageIds: readonly string[];
}

/** `listOutsideAgents`: by name. Empty when nobody listens. */
export interface OutsideAgentListResponse extends Versioned {
  readonly agents: OutsideAgent[];
}
