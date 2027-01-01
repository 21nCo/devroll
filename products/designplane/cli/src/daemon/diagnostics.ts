import type { Diagnostic, Frame } from "@designplane/core";

const BRIEF_WAIT_MS = 5000;
const MAX_MESSAGE_LENGTH = 2000;

function fromFrame(frame: Frame): Diagnostic[] {
  return frame.warnings.map((message) => ({ severity: "warning", message, filePath: frame.filePath, line: null, column: null }));
}

/** The error a Vite dev server reports for a module that failed to compile, read from its error response. */
function compileError(body: string, filePath: string): Diagnostic {
  let message = "";
  let line: number | null = null;
  let column: number | null = null;
  // Vite's error page carries the error as a JSON object for its overlay.
  const embedded = /const error = (\{.*\})\s*$/m.exec(body)?.[1];
  if (embedded) {
    try {
      const error = JSON.parse(embedded) as { message?: unknown; loc?: { line?: unknown; column?: unknown } };
      if (typeof error.message === "string") message = error.message;
      if (typeof error.loc?.line === "number") line = Math.max(1, Math.trunc(error.loc.line));
      if (typeof error.loc?.column === "number") column = Math.max(0, Math.trunc(error.loc.column));
    } catch {
      // Not the shape expected: fall back to the text of the page.
    }
  }
  if (!message) message = body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() || "The dev server could not compile this frame.";
  return { severity: "error", message: message.slice(0, MAX_MESSAGE_LENGTH), filePath, line, column };
}

/**
 * Where the dev server serves a frame's module: the file's path in the project below the server's base path (`/`,
 * or `/app/` for a dev server with a `base`). Outside the base a dev server answers 404 for a module, broken or not.
 */
export function frameModuleUrl(frame: Pick<Frame, "filePath">, devServerOrigin: string, base = "/"): URL {
  return new URL(`${base.endsWith("/") ? base : `${base}/`}${frame.filePath}`, devServerOrigin);
}

export interface FrameDiagnosticsOptions {
  readonly fetch?: typeof fetch;
  readonly waitMs?: number;
  /** The dev server's base path, as it registered it. Defaults to `/`. */
  readonly base?: string;
}

/**
 * Diagnostics for a frame that was just written: its import warnings and, when a dev server is registered, the
 * compile error the dev server reports for the file. The dev server is asked for the frame's module, below its base
 * path, and given a short time to answer; a dev server that does not answer adds a warning instead of failing the write.
 */
export async function frameDiagnostics(frame: Frame, devServerOrigin: string | null, options: FrameDiagnosticsOptions = {}): Promise<Diagnostic[]> {
  const diagnostics = fromFrame(frame);
  if (!devServerOrigin) return diagnostics;
  try {
    const response = await (options.fetch ?? fetch)(frameModuleUrl(frame, devServerOrigin, options.base), {
      headers: { accept: "*/*" },
      signal: AbortSignal.timeout(options.waitMs ?? BRIEF_WAIT_MS),
      redirect: "error",
    });
    const body = await response.text();
    if (response.status >= 500) diagnostics.push(compileError(body, frame.filePath));
  } catch {
    diagnostics.push({ severity: "warning", message: `The dev server at ${devServerOrigin} did not answer, so the frame was not compiled.`, filePath: frame.filePath, line: null, column: null });
  }
  return diagnostics;
}
