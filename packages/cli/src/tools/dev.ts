import { lstat } from "node:fs/promises";
import path from "node:path";
import { defineTool } from "@devroll/tools";
import { z } from "zod";
import type { MountedTools } from "../contracts.js";
import { argumentValue, executeJson, jsonResult, pathValue, valueOption, type Executor, type ExecutorContext } from "./executor.js";
import { isMissingPath, workspacePath, WorkspacePathError } from "./workspace.js";

const configOnly = { config: pathValue.optional() };
const selection = {
  ...configOnly,
  runtime: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/).optional(),
};
const profile = { profile: argumentValue.optional() };
const configInput = z.strictObject(configOnly);
const selectionInput = z.strictObject(selection);
const logsInput = z.strictObject({ ...selection, name: argumentValue.optional(), tail: z.int().nonnegative().optional() });
const doctorInput = z.strictObject({ ...selection, ...profile });
const urlInput = z.strictObject({ ...selection, name: argumentValue.optional() });
const startInput = z.strictObject({
  ...selection,
  ...profile,
  timeout: z.number().positive().max(2_147_483).optional(),
  rerunTask: z.array(argumentValue).optional(),
  name: z.array(argumentValue).optional(),
});

function decimalSeconds(value: number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const [coefficient, exponent] = String(value).split("e-");
  return exponent === undefined ? coefficient : `0.${"0".repeat(Number(exponent) - 1)}${coefficient!.replace(".", "")}`;
}

function runtimeOptions(input: z.output<typeof selectionInput>): string[] {
  return valueOption("runtime", input.runtime);
}

function startOptions(input: z.output<typeof startInput>): string[] {
  return [
    ...runtimeOptions(input),
    ...valueOption("profile", input.profile),
    ...valueOption("timeout", decimalSeconds(input.timeout)),
    ...(input.rerunTask ?? []).flatMap(task => ["--rerun-task", task]),
    ...(input.name ?? []).flatMap(name => ["--name", name]),
  ];
}

async function selectManifest(cwd: string, input?: string): Promise<string | undefined> {
  if (input !== undefined) {
    await workspacePath(cwd, input, "config", { kind: "file", allowMissing: true });
    return path.resolve(cwd, input);
  }
  const { DEVFN_CONFIG_CANDIDATES } = await import("@devroll/dev/config");
  for (const name of DEVFN_CONFIG_CANDIDATES) {
    const candidate = path.join(cwd, name);
    try { await lstat(candidate); }
    catch (error) {
      if (isMissingPath(error)) continue;
      throw new WorkspacePathError("The Dev manifest could not be verified inside the MCP workspace.");
    }
    await workspacePath(cwd, candidate, "config", { kind: "file" });
    return candidate;
  }
}

export async function mountTools(context: ExecutorContext): Promise<MountedTools> {
  const { cwd, env = process.env } = context;
  function command<Schema extends z.ZodType<{ config?: string }>>(
    name: string,
    description: string,
    readOnlyHint: boolean,
    input: Schema,
    args: (input: z.output<Schema>) => string[],
  ) {
    return defineTool({
      name: `devroll_${name}`, description, input, annotations: { readOnlyHint },
      async handler(value, _context, extra) {
        let manifest: string | undefined;
        try { manifest = await selectManifest(cwd, value.config); }
        catch (error) {
          if (!(error instanceof WorkspacePathError)) throw error;
          return jsonResult({ ok: false, error: { code: "DEVFN_CONFIG_PATH_ESCAPE", message: error.message } }, true);
        }
        const cli = await import("@devroll/dev/cli");
        // A missing manifest must never make the ordinary CLI search the workspace's parents.
        const { runWorkspaceCli } = cli as typeof cli & { runWorkspaceCli?: Executor };
        const execute = manifest === undefined ? runWorkspaceCli : cli.runCli;
        if (!execute) {
          return jsonResult({ ok: false, error: { code: "DEVFN_CONFIG_NOT_FOUND", message: `No Devroll manifest found from ${cwd}.` } }, true);
        }
        return executeJson(execute, [
          ...args(value), ...valueOption("config", manifest),
        ], cwd, env, extra.signal);
      },
    });
  }

  return {
    set: {
      name: "dev",
      tools: [
        command("up", "Start a trusted local development profile", false, startInput, input => ["up", ...startOptions(input)]),
        command("down", "Stop the selected owned runtime", false, selectionInput, input => ["down", ...runtimeOptions(input)]),
        command("ps", "Inspect runtime health and addresses (runs the configured readiness checks)", false, selectionInput, input => ["status", ...runtimeOptions(input)]),
        command("logs", "Read redacted runtime logs", true, logsInput, input => [
          "logs", ...(input.name === undefined ? [] : [input.name]), ...runtimeOptions(input), ...valueOption("tail", input.tail),
        ]),
        command("doctor", "Diagnose prerequisites, routes and leases, reclaim stale attaches", false, doctorInput, input => [
          "doctor", ...runtimeOptions(input), ...valueOption("profile", input.profile),
        ]),
        command("dev_restart", "Replace the selected runtime", false, startInput, input => ["restart", ...startOptions(input)]),
        command("dev_runtimes", "List recorded runtimes", true, configInput, () => ["runtimes"]),
        command("dev_url", "Resolve local development URLs (runs the configured readiness checks)", false, urlInput, input => [
          "url", ...(input.name === undefined ? [] : [input.name]), ...runtimeOptions(input),
        ]),
        command("dev_ports", "Reconcile and inspect port allocations", false, configInput, () => ["ports"]),
      ],
    },
    async close() {},
  };
}
