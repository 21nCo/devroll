import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

/** What a finite command hands back: the exit code, the data `--json` prints, and the lines text mode prints. */
export interface CommandResult {
  readonly exitCode: number;
  readonly data: unknown;
  readonly lines: readonly string[];
}

/** A mistake in how the command was called: reported with exit code 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** The real path of the project a command works on: `--project`, or the current directory. */
export async function resolveProjectRoot(project: string | undefined, cwd: string = process.cwd()): Promise<string> {
  try {
    return await realpath(resolve(cwd, project ?? "."));
  } catch {
    throw new UsageError(`The project directory ${JSON.stringify(project ?? cwd)} does not exist.`);
  }
}
