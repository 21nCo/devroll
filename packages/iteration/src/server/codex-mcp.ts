import { execFile } from "node:child_process";
import { basename } from "node:path";
import type { AgentAdapter } from "@devroll/harness";
import { adapterMissing, factsOf, type AdapterFacts } from "./describe.js";

/** The part of an agent home the registration needs. */
export interface CodexHome {
  readonly agent: string;
  readonly directory: string | null;
}

const PASSED_ENV = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SHELL"] as const;

/** The CLI's environment: a short allow list, and the home under the variable the CLI reads it from. */
function homeEnvironment(variable: string | null, home: CodexHome): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of PASSED_ENV) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (home.directory !== null && variable !== null) env[variable] = home.directory;
  return env;
}

function run(executable: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(executable, [...args], { env, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${basename(executable)} ${args.slice(0, 2).join(" ")} failed: ${(stderr || error.message).trim().split("\n")[0]}`, { cause: error }));
      else resolve(stdout);
    });
  });
}

/** Whether `codex mcp list` output names the server; it accepts the JSON form and the table form. */
export function listsMcpServer(output: string, name: string): boolean {
  try {
    const parsed: unknown = JSON.parse(output);
    if (Array.isArray(parsed)) return parsed.some((entry) => (entry as { name?: unknown } | null)?.name === name);
    if (parsed && typeof parsed === "object") {
      const servers = (parsed as { mcp_servers?: unknown; servers?: unknown }).mcp_servers ?? (parsed as { servers?: unknown }).servers ?? parsed;
      if (Array.isArray(servers)) return servers.some((entry) => (entry as { name?: unknown } | null)?.name === name);
      return typeof servers === "object" && servers !== null && name in servers;
    }
  } catch {
    // The table form.
  }
  return output.split("\n").some((line) => line.trim().split(/\s+/)[0] === name);
}

export interface CodexRegistration {
  /** Registers the product's MCP server in a Codex home. Only called when the owner asks for it. */
  registerMcpInHome(home: CodexHome): Promise<void>;
  /** Whether a Codex home lists the server; null when that cannot be read (Codex missing, say). */
  isMcpRegistered(home: CodexHome): Promise<boolean | null>;
}

export interface HomeMcpRegistrationOptions {
  /** The name the server is registered under, such as `designplane`. */
  readonly name: string;
  /** The command that starts the server, executable first. */
  readonly command: readonly string[];
  /** The agents the daemon runs. Each says whether it reads MCP servers from its home, and how to add one there. */
  readonly adapters: Readonly<Record<string, AgentAdapter>>;
  /** Other executables than the adapters' own, by agent kind. */
  readonly executables?: Readonly<Record<string, string | undefined>>;
}

/**
 * Registers a product's MCP server for agents that read their servers from their home (Codex: `codex mcp add`),
 * with the commands each adapter names. Agents that take servers per session need nothing here.
 */
export function homeMcpRegistration(options: HomeMcpRegistrationOptions): CodexRegistration {
  const { name, command } = options;
  /** The agent's facts when its servers live in its home, `true` when they are given per session, else null. */
  const lookup = (home: CodexHome): AdapterFacts | true | null => {
    const facts = factsOf(options.adapters, home.agent);
    if (!facts) return null;
    return facts.description.mcp === "session" ? true : facts;
  };
  const call = (facts: AdapterFacts, args: readonly string[], home: CodexHome) =>
    run(options.executables?.[home.agent] ?? facts.executable, args, homeEnvironment(facts.description.home?.variable ?? null, home));
  return {
    async registerMcpInHome(home) {
      const facts = lookup(home);
      if (facts === true) return;
      if (facts === null) throw new Error(adapterMissing(home.agent));
      if (!facts.homeMcp) throw new Error(`${facts.description.displayName} does not say how to add an MCP server to its home`);
      await call(facts, facts.homeMcp.addArgs(name, command), home);
    },
    async isMcpRegistered(home) {
      const facts = lookup(home);
      if (facts === true) return true;
      if (!facts?.homeMcp) return null;
      try {
        return (facts.homeMcp.lists ?? listsMcpServer)(await call(facts, facts.homeMcp.listArgs, home), name);
      } catch {
        return null;
      }
    },
  };
}

export interface CodexMcpRegistrationOptions {
  /** The name the server is registered under, such as `designplane`. */
  readonly name: string;
  /** The command that starts the server, executable first. */
  readonly command: readonly string[];
  /** The Codex executable. Defaults to `codex`. */
  readonly executable?: string;
}

/** `homeMcpRegistration` for Codex alone, for a caller that has no adapters at hand. Homes of other agents need nothing. */
export function codexMcpRegistration(options: CodexMcpRegistrationOptions): CodexRegistration {
  const { name, command, executable } = options;
  const codex = { kind: "codex", capabilities: { approvals: false, streamingText: false, sessionMcpServers: false, presetChangeable: false }, versionFloor: "0.0.0" } as AgentAdapter;
  const registration = homeMcpRegistration({ name, command, adapters: { codex }, ...(executable ? { executables: { codex: executable } } : {}) });
  return {
    registerMcpInHome: async (home) => { if (home.agent === "codex") await registration.registerMcpInHome(home); },
    isMcpRegistered: async (home) => (home.agent === "codex" ? registration.isMcpRegistered(home) : true),
  };
}
