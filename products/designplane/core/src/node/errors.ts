/** Why a frame file operation was refused. */
export type DesignplaneFileErrorCode = "invalid_path" | "invalid_request" | "not_found" | "conflict" | "exists";

/** A refused read, write, delete or promote. The message is safe to show to the person or agent that asked. */
export class DesignplaneFileError extends Error {
  readonly code: DesignplaneFileErrorCode;

  constructor(code: DesignplaneFileErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DesignplaneFileError";
    this.code = code;
  }
}

export function isDesignplaneFileError(error: unknown): error is DesignplaneFileError {
  return error instanceof DesignplaneFileError;
}

export function errnoCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}
