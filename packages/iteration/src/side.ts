import type { Message, Recipient, Thread } from "./protocol.js";

export interface Holder {
  readonly side: Recipient;
  readonly name: string | null;
  readonly busy: boolean;
}

/**
 * The side that wrote an agent's message. Null for a user's message, and for a line the daemon itself wrote (what an
 * undo did, a turn that was cut short), which names nobody.
 */
export function authorSide(message: Pick<Message, "author" | "turnId">): Recipient | null {
  if (message.author.kind !== "agent") return null;
  if (message.turnId !== null) return "built-in";
  return message.author.name === null ? null : "outside";
}

/**
 * The side a thread belongs to: what it was made with or moved to, else whoever answered in it last. Null when
 * neither says: such a thread goes where the project's messages go.
 */
export function threadSide(thread: Pick<Thread, "recipient" | "messages">): Recipient | null {
  if (thread.recipient) return thread.recipient;
  for (let index = thread.messages.length - 1; index >= 0; index -= 1) {
    const side = authorSide(thread.messages[index] as Message);
    if (side) return side;
  }
  return null;
}

/** Who is working on a thread or last read or answered it, within its assigned side if it has one. */
export function threadHolder(thread: Thread, running: boolean): Holder | null {
  const assigned = thread.recipient;
  if (thread.claim && assigned !== "built-in") return { side: "outside", name: thread.claim.by, busy: true };
  if (running && assigned !== "outside") return { side: "built-in", name: null, busy: true };
  for (let index = thread.messages.length - 1; index >= 0; index -= 1) {
    const message = thread.messages[index];
    if (!message) continue;
    const side = authorSide(message);
    if (side && (!assigned || assigned === side)) return { side, name: message.author.name, busy: false };
    if (message.author.kind === "user" && message.readAt) {
      const reader = message.deliveryId ? "outside" : "built-in";
      if (!assigned || assigned === reader) return { side: reader, name: message.readBy ?? null, busy: false };
    }
  }
  return assigned ? { side: assigned, name: null, busy: false } : null;
}
