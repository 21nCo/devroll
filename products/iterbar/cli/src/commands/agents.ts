import { describeLoadedAdapters, loadAgentAdapters } from "@devroll/iteration/server";

export const AGENTS_USAGE = `Usage: iterbar agents [--file <path>]

Lists the agents the bar's built-in chat can run: Claude Code and Codex, and every adapter named in
your adapters file (~/.config/devroll/adapters.json), with the reason for each one that was skipped.
An adapter is code that runs inside the daemon with your rights: list only ones you trust. This
command imports them, as the daemon does when it starts.

Options:
  --file <path>  Read this adapters file instead
  -h, --help     Show this help
`;

export interface AgentsCommandIo {
  readonly stdout: Pick<NodeJS.WritableStream, "write">;
  readonly stderr: Pick<NodeJS.WritableStream, "write">;
}

/** `iterbar agents`: what the daemon would load from the user's adapters file, and why anything was skipped. */
export async function runAgents(args: readonly string[], io: AgentsCommandIo = process): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    io.stdout.write(AGENTS_USAGE);
    return 0;
  }
  const [flag, file, ...rest] = args;
  if (args.length > 0 && (flag !== "--file" || file === undefined || rest.length > 0)) {
    io.stderr.write(`iterbar agents: unexpected arguments\n\n${AGENTS_USAGE}`);
    return 2;
  }
  const [{ claudeCode }, { codex }] = await Promise.all([import("@devroll/harness/claude-code"), import("@devroll/harness/codex")]);
  const builtIn = { "claude-code": claudeCode, codex };
  const loaded = await loadAgentAdapters({ builtIn, ...(file === undefined ? {} : { file }) });
  io.stdout.write(`${describeLoadedAdapters(loaded, Object.keys(builtIn)).join("\n")}\n`);
  return 0;
}
