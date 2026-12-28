import { HarnessError } from "./errors.js";
import type { AgentAdapter, AgentCapabilities, AgentDescription, AgentHomeMcp, AgentMark, KnownAgentKind } from "./types.js";

/** The kinds of the adapters this package ships. An adapter of your own must use another. */
export const KNOWN_AGENT_KINDS: readonly KnownAgentKind[] = Object.freeze(["claude-code", "codex"] as const);

/** A kind is a lower-case slug: a letter, then letters, digits and single hyphens, 40 characters at most. */
export const AGENT_KIND_PATTERN = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,39}$/;

const VIEW_BOX = /^-?\d+(?:\.\d+)?(?: -?\d+(?:\.\d+)?){3}$/;
const PATH_DATA = /^[MmZzLlHhVvCcSsQqTtAa0-9eE .,+-]+$/;
const MAX_PATH_LENGTH = 20_000;
const VERSION = /^\d+\.\d+\.\d+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isAgentKind(value: unknown): value is string {
  return typeof value === "string" && AGENT_KIND_PATTERN.test(value);
}

/** True for a mark that is safe to draw: a numeric view box and path data made of path commands and numbers only. */
export function isSafeAgentMark(mark: unknown): mark is AgentMark {
  const { viewBox, path } = (mark ?? {}) as Partial<AgentMark>;
  return typeof viewBox === "string" && VIEW_BOX.test(viewBox)
    && typeof path === "string" && path.length <= MAX_PATH_LENGTH && PATH_DATA.test(path);
}

const isText = (value: unknown, limit = 200): value is string => typeof value === "string" && value.trim() !== "" && value.length <= limit;
const isCommand = (value: unknown): boolean => value === null || isText(value, 300);

/** What is wrong with a description, in words; empty when it is sound. */
export function describeAgentProblems(description: unknown): string[] {
  const problems: string[] = [];
  if (typeof description !== "object" || description === null) return ["description must be an object"];
  const value = description as Partial<AgentDescription>;
  if (!isText(value.displayName, 60)) problems.push("description.displayName must be a short name");
  if (!isText(value.shortName, 30)) problems.push("description.shortName must be a short name");
  if (!value.home || !ENV_NAME.test(String(value.home.variable)) || !isText(value.home.hint, 300)) problems.push("description.home needs an environment variable name and a hint");
  if (value.home?.example !== undefined && !isText(value.home.example, 200)) problems.push("description.home.example must be a path");
  if (!isText(value.executable, 100)) problems.push("description.executable must be an executable name");
  if (!value.commands || !isCommand(value.commands.install) || !isCommand(value.commands.signIn) || !isCommand(value.commands.update)) {
    problems.push("description.commands needs install, signIn and update, each a command or null");
  }
  if (!Array.isArray(value.models) || value.models.length > 50 || value.models.some((model) => !isText(model?.id, 100) || !isText(model?.label, 100))) {
    problems.push("description.models must be a list of { id, label }");
  }
  if (value.mcp !== "session" && value.mcp !== "home") problems.push("description.mcp must be \"session\" or \"home\"");
  if (typeof value.sessionKeeps?.model !== "boolean" || typeof value.sessionKeeps.permission !== "boolean") problems.push("description.sessionKeeps needs model and permission");
  if (!Array.isArray(value.permissions) || value.permissions.length === 0 || value.permissions.some((preset) => preset !== "edit" && preset !== "read-only")) {
    problems.push("description.permissions must list \"edit\", \"read-only\" or both");
  }
  if (typeof value.versionFloor !== "string" || !VERSION.test(value.versionFloor)) problems.push("description.versionFloor must be a version such as 1.2.3");
  const usage = value.usage;
  if (typeof usage?.cachedInInput !== "boolean" || !["turn", "conversation"].includes(usage.tokens) || !["turn", "process"].includes(usage.cost)) {
    problems.push("description.usage must say how the CLI counts tokens and cost");
  }
  if (value.mark !== undefined && !isSafeAgentMark(value.mark)) problems.push("description.mark must be a numeric viewBox and plain SVG path data");
  return problems;
}

/** What is wrong with a value offered as an adapter, in words; empty when it can be used. */
export function agentAdapterProblems(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return ["an adapter must be an object"];
  const adapter = value as Partial<AgentAdapter>;
  const problems: string[] = [];
  if (!isAgentKind(adapter.kind)) problems.push("kind must be a lower-case slug such as my-agent");
  if (typeof adapter.start !== "function") problems.push("start must be a function");
  if (typeof adapter.probe !== "function") problems.push("probe must be a function");
  const capabilities = adapter.capabilities as Partial<AgentCapabilities> | undefined;
  for (const name of ["approvals", "streamingText", "sessionMcpServers", "presetChangeable"] as const) {
    if (typeof capabilities?.[name] !== "boolean") problems.push(`capabilities.${name} must be true or false`);
  }
  if (typeof adapter.versionFloor !== "string" || !VERSION.test(adapter.versionFloor)) problems.push("versionFloor must be a version such as 1.2.3");
  if (adapter.description !== undefined) problems.push(...describeAgentProblems(adapter.description));
  const homeMcp = adapter.homeMcp as Partial<AgentHomeMcp> | undefined;
  if (homeMcp !== undefined && (typeof homeMcp.addArgs !== "function" || !Array.isArray(homeMcp.listArgs))) problems.push("homeMcp needs addArgs and listArgs");
  return problems;
}

export interface AgentAdapterDefinition {
  readonly kind: string;
  /** `sessionMcpServers` must agree with `description.mcp`. */
  readonly capabilities: AgentCapabilities;
  readonly description: AgentDescription;
  /** Needed when `description.mcp` is `home`. */
  readonly homeMcp?: AgentHomeMcp;
  readonly start: AgentAdapter["start"];
  readonly probe: AgentAdapter["probe"];
}

/**
 * Builds an adapter from its parts and checks it, so a mistake shows when the adapter is defined and not in the
 * middle of a session. Throws `HARNESSFN_INVALID_OPTION` naming everything that is wrong.
 */
export function defineAgentAdapter(definition: AgentAdapterDefinition): AgentAdapter {
  const adapter: AgentAdapter = {
    kind: definition.kind,
    capabilities: definition.capabilities,
    versionFloor: definition.description?.versionFloor,
    description: definition.description,
    ...(definition.homeMcp ? { homeMcp: definition.homeMcp } : {}),
    start: definition.start,
    probe: definition.probe,
  };
  const problems = agentAdapterProblems(adapter);
  if (definition.description === undefined) problems.push("description is required");
  else if (definition.capabilities?.sessionMcpServers !== (definition.description.mcp === "session")) problems.push("capabilities.sessionMcpServers must be true exactly when description.mcp is \"session\"");
  if (definition.description?.mcp === "home" && !definition.homeMcp) problems.push("homeMcp is required when description.mcp is \"home\"");
  if (problems.length > 0) throw new HarnessError("HARNESSFN_INVALID_OPTION", `The agent adapter ${String(definition.kind)} is not valid: ${problems.join("; ")}.`);
  return Object.freeze(adapter);
}
