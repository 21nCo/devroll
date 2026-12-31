import { DaemonHttpError } from "@devroll/local-daemon";
import type { IterationErrorCode } from "../protocol.js";

const STATUS: Readonly<Record<IterationErrorCode, number>> = Object.freeze({
  thread_not_found: 404,
  turn_running: 409,
  no_turn_running: 409,
  thread_claimed: 409,
  agent_not_set: 409,
  agent_unavailable: 409,
  session_limit: 429,
  approval_not_found: 404,
  nothing_to_undo: 409,
  home_not_found: 404,
  invalid_home: 400,
  invalid_request: 400,
  outside_agent_chosen: 409,
});

/** The error a request ends with, in the daemon's `{ schemaVersion, error: { code, message } }` body. */
export function iterationError(code: IterationErrorCode, message: string): DaemonHttpError<IterationErrorCode> {
  return new DaemonHttpError(STATUS[code], code, message);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
