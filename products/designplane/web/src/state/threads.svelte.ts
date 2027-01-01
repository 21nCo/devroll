import { isUnread, threadHolder, type Holder, type OutsideAgent, type Recipient, type Thread, type TurnState } from "@devroll/iteration";
import type { IterationClient, IterationState } from "@devroll/iteration/client";
import { agentForNewMessage, agentName } from "@devroll/iteration/ui";
import { anchorFrameId } from "../canvas/comment";

const ACTIVE_TURN = new Set<TurnState["status"]>(["running", "awaiting-approval"]);

export type { Holder } from "@devroll/iteration";

/** The iteration client's threads and turns as runes. */
export class ThreadsState {
  threads = $state.raw<readonly Thread[]>([]);
  turns = $state.raw<ReadonlyMap<string, TurnState>>(new Map());
  connection = $state<IterationState["connection"]>("idle");
  /** Who gets the owner's messages in this project. */
  recipient = $state<Recipient>("built-in");
  builtInName = $state("Built-in agent");
  /** The built-in agent that gets the next new message, by the name the chat shows. */
  newMessageName = $state("Built-in agent");
  /** The agents from outside that listen now. Empty: a message is kept until one does. */
  listening = $state.raw<readonly OutsideAgent[]>([]);

  /** Threads an agent is working on now, newest first. */
  readonly working: readonly Thread[] = $derived(this.threads.filter((thread) => {
    const turn = this.turns.get(thread.id);
    return turn !== undefined && ACTIVE_TURN.has(turn.status);
  }));
  /** Frames those threads are anchored to. */
  readonly workingFrames: ReadonlySet<string> = $derived(new Set([
    ...this.working,
    ...this.threads.filter(({ claim, status }) => claim !== null || status === "working"),
  ].map(anchorFrameId).filter((id) => id !== null)));

  readonly client: IterationClient;

  constructor(client: IterationClient) {
    this.client = client;
  }

  /** Follows the client. Returns the function that stops it. */
  follow(): () => void {
    const sync = (state: IterationState) => {
      this.threads = state.threads;
      this.turns = state.turns;
      this.connection = state.connection;
      this.recipient = state.defaults?.recipient ?? "built-in";
      this.builtInName = state.agents?.find(({ kind }) => kind === state.defaults?.agent?.agent)?.displayName ?? "Built-in agent";
      const next = agentForNewMessage(state);
      this.newMessageName = next ? agentName(next.agent, state.agents) : "Built-in agent";
      this.listening = state.outsideAgents ?? [];
    };
    sync(this.client.getState());
    return this.client.subscribe(sync);
  }

  byId(threadId: string | null): Thread | null {
    return threadId === null ? null : this.threads.find((thread) => thread.id === threadId) ?? null;
  }

  /**
   * Who has a thread now. Null when it has neither an assigned side nor a reader or answerer.
   */
  holder(thread: Thread): Holder | null {
    return threadHolder(thread, this.working.some(({ id }) => id === thread.id));
  }

  /** Whether the thread has a message that no agent has yet. */
  waits(thread: Thread): boolean {
    return thread.messages.some(isUnread);
  }
}
