import type { McpFnToolDefinition } from "@mcpfn/core";
import { z } from "zod";
import type { ToolContext } from "../contracts.js";

export interface ExecutorContext extends ToolContext {
  readonly env?: NodeJS.ProcessEnv;
}

interface ExecutorOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  signal: AbortSignal;
}

export type Executor = (argv: readonly string[], options: ExecutorOptions) => Promise<number>;
export type ToolResult = Awaited<ReturnType<McpFnToolDefinition["handler"]>>;

export const pathValue = z.string().min(1).refine(value => !value.includes("\0"), "Expected a valid path.");
export const argumentValue = z.string().min(1).refine(
  value => !value.startsWith("-") && !value.includes("\0"),
  "Expected a value that cannot be interpreted as an option.",
);

export function valueOption(name: string, value: string | number | undefined): string[] {
  return value === undefined ? [] : [`--${name}`, String(value)];
}

export function jsonResult(result: Record<string, unknown>, isError: boolean): ToolResult {
  return {
    structuredContent: result,
    content: [{ type: "text", text: JSON.stringify(result) }],
    isError,
  };
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch { /* A diagnostic can accompany the command's JSON result. */ }
}

export async function executeJson(
  execute: Executor,
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<ToolResult> {
  signal.throwIfAborted();
  let stdout = "";
  const stderr: string[] = [];
  const status = await execute([...argv, "--json"], {
    cwd, env, signal,
    stdout: text => { stdout += text; },
    stderr: text => { stderr.push(text); },
  });
  let output = jsonObject(stdout);
  if (!stdout.trim() && status !== 0) {
    output = stderr.reverse().map(jsonObject).find(value => value !== undefined);
  }
  return output === undefined
    ? jsonResult({ ok: false, error: { code: "DEVROLL_MCP_INVALID_RESULT", message: "The command did not return a JSON result." } }, true)
    : jsonResult(output, status !== 0);
}
