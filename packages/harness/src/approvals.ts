import { HarnessError } from "./errors.js";
import type { ApprovalDecision } from "./types.js";

/** The public response only names an id. Reusing it would make an old answer valid again. */
export class Approvals {
  readonly #seen = new Set<string>();
  readonly #pending = new Map<string, { turnId: string; input: unknown }>();

  register(id: string): boolean {
    if (!id.trim() || this.#seen.has(id)) {
      this.#pending.delete(id);
      return false;
    }
    this.#seen.add(id);
    return true;
  }

  open(id: string, turnId: string, input: unknown): void {
    // The object sent to the event reader is mutable, even for a readonly event.
    this.#pending.set(id, { turnId, input: structuredClone(input) });
  }

  cancel(id: string): boolean {
    this.#seen.add(id);
    return this.#pending.delete(id);
  }

  clear(): void {
    this.#pending.clear();
  }

  take(id: string, turnId: string, decision: ApprovalDecision): { answer: ApprovalDecision; input: unknown } {
    const request = this.#pending.get(id);
    if (!request || request.turnId !== turnId) throw unknownApproval();
    const invalid = () => new HarnessError("HARNESSFN_INVALID_OPTION", 'A decision is "allow" or "deny" with an optional denial message.');
    if (!decision || typeof decision !== "object" || Array.isArray(decision)) throw invalid();
    const behavior = Object.getOwnPropertyDescriptor(decision, "behavior")?.value;
    const message = Object.getOwnPropertyDescriptor(decision, "message");
    if ((behavior !== "allow" && behavior !== "deny") ||
        (message && (behavior !== "deny" || !("value" in message) || (message.value !== undefined && typeof message.value !== "string"))) ||
        Object.keys(decision).some(key => key !== "behavior" && key !== "message")) throw invalid();

    // Claim synchronously before the write, including when two callers race.
    if (!this.#pending.delete(id)) throw unknownApproval();
    return { answer: behavior === "allow" ? { behavior } : { behavior, message: message?.value }, input: request.input };
  }
}

export function unknownApproval(): HarnessError {
  return new HarnessError("HARNESSFN_UNKNOWN_APPROVAL", "No permission request with that id is waiting.");
}
