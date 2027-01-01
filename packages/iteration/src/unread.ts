import type { Message, Thread } from "./protocol.js";

/** Statuses in which a message still waits for an agent. The user put the others aside. */
const DELIVERABLE: ReadonlySet<Thread["status"]> = new Set(["open", "working", "needs-info"]);

/** True for a user's message that was stored for an agent from outside and that no agent has yet. */
export function isUnread(message: Message): boolean {
  return message.author.kind === "user" && message.readAt === null;
}

/**
 * The user's messages in a thread that wait for an agent from outside, oldest first. Each message counts by itself,
 * whatever the agent said or did in the thread since. A message written before the daemon kept a time of reading has
 * no `readAt` at all: it waits when it is at the end of an open thread, unanswered.
 */
export function unreadMessages(thread: Pick<Thread, "status" | "messages">): Message[] {
  if (!DELIVERABLE.has(thread.status)) return [];
  const unanswered = thread.status === "open" ? thread.messages.map(({ author }) => author.kind).lastIndexOf("agent") + 1 : thread.messages.length;
  return thread.messages.filter((message, index) => isUnread(message)
    || (index >= unanswered && message.author.kind === "user" && message.readAt === undefined));
}
