import type { ToolSet } from "@devroll/tools";

export type GroupName = "dev" | "probe" | "review";

export interface CommandContext {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly signal?: AbortSignal;
}

export interface ToolContext {
  readonly cwd: string;
}

export interface MountedTools {
  readonly set: ToolSet<ToolContext>;
  close(): Promise<void>;
}

export interface CommandGroup {
  readonly name: GroupName;
  run(argv: readonly string[], context: CommandContext): Promise<number>;
  mountTools(context: ToolContext): Promise<MountedTools>;
}

export type GroupLoader = () => Promise<CommandGroup>;
