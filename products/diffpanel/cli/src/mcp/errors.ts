/** The `error.code` of a failed tool call: the server's own codes, or a code the review daemon answered with. */
export class DiffpanelToolError extends Error {
  constructor(readonly code: string, message: string, readonly details: Readonly<Record<string, unknown>> = {}, options?: ErrorOptions) {
    super(message, options);
    this.name = "DiffpanelToolError";
  }
}
