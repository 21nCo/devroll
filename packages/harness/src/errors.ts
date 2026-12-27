export type HarnessErrorCode =
  | "HARNESSFN_UNSUPPORTED_PLATFORM"
  | "HARNESSFN_BYPASS_REFUSED"
  | "HARNESSFN_INVALID_OPTION"
  | "HARNESSFN_TURN_RUNNING"
  | "HARNESSFN_SESSION_CLOSED"
  | "HARNESSFN_UNKNOWN_APPROVAL"
  | "HARNESSFN_APPROVALS_UNSUPPORTED"
  | "HARNESSFN_SEND_FAILED";

export class HarnessError extends Error {
  readonly code: HarnessErrorCode;

  constructor(code: HarnessErrorCode, message: string) {
    super(message);
    this.name = "HarnessError";
    this.code = code;
  }
}

export class ProcessCleanupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProcessCleanupError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
