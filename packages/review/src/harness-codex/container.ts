import { randomUUID } from "node:crypto";

import { unconfirmedHarnessCleanup } from "../core/coordinator.js";
import type { CommandResult, CommandRunner, CommandRunnerOptions } from "../core/process.js";

export interface CodexContainerCleanupFailure {
  readonly container: "unconfirmed";
  readonly containerName: string;
}

export interface CodexContainerCleanupResult {
  /** Live execution metadata for the caller's exit decision. */
  readonly cleanup?: CodexContainerCleanupFailure;
}

interface OwnedContainer {
  name: string;
  cleanup?: CodexContainerCleanupFailure;
}

export function newContainer(): OwnedContainer {
  return { name: `reviewfn-harness-${randomUUID()}` };
}

export async function runContainer(container: OwnedContainer, runner: CommandRunner, args: string[], options: CommandRunnerOptions): Promise<CommandResult> {
  const argv = ["run", "--name", container.name, ...args];
  if (options.signal?.aborted) return runner("docker", argv, options);
  let result: CommandResult | undefined;
  try {
    result = await runner("docker", argv, options);
    return result;
  } finally {
    if (!await confirmedRemoval(container.name, runner, options, result)) {
      container.cleanup = { container: "unconfirmed", containerName: container.name };
    }
  }
}

function succeeded(result: CommandResult | undefined): result is CommandResult {
  return result?.code === 0 && result.signal === null && !result.timedOut && !result.canceled;
}

async function confirmedRemoval(name: string, runner: CommandRunner, { cwd, env }: CommandRunnerOptions, run: CommandResult | undefined): Promise<boolean> {
  const deadline = performance.now() + 10_000;
  let cleanupError: unknown;
  const docker = async (args: string[]) => {
    const timeoutMs = Math.floor(deadline - performance.now());
    if (timeoutMs <= 0) return undefined;
    try { return await runner("docker", args, { cwd, env, timeoutMs, maxOutputBytes: 64_000 }); }
    catch (error) {
      if (unconfirmedHarnessCleanup(error)) cleanupError = error;
      return undefined;
    }
  };
  const list = async (filter: string, format: string): Promise<string | undefined> => {
    const listed = await docker(["container", "ls", "--all", "--no-trunc", "--filter", filter, "--format", format]);
    return succeeded(listed) && !listed.stderr.trim() ? listed.stdout.trim() : undefined;
  };
  const listed = await list(`name=${name}`, "{{.ID}}\t{{.Names}}");
  // If the run did not complete successfully, an empty listing cannot rule out an in-flight creation request.
  if (listed === "") return succeeded(run);
  if (listed === undefined) return false;
  const row = /^([a-f0-9]{64})\t([^\t\r\n]+)$/.exec(listed);
  if (!row || row[2] !== name) return false;
  // Remove by immutable ID so the operation cannot act on a different container that takes the name.
  const id = row[1];
  const removed = await docker(["rm", "--force", id]);
  const absent = succeeded(removed) || await list(`id=${id}`, "{{.ID}}") === "";
  if (cleanupError !== undefined) throw cleanupError;
  return absent;
}
