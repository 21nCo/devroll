/**
 * What the adapters of this package are built from, for writing one of your own: turn and lifetime bookkeeping, a
 * child process that leads its own process group, the allow-listed environment, option checks and defensive
 * readers for a CLI's JSON output. See "Writing an adapter" in the README and `example-adapter.ts`.
 */
export { agentAdapterProblems, AGENT_KIND_PATTERN, defineAgentAdapter, isAgentKind, isSafeAgentMark, KNOWN_AGENT_KINDS, type AgentAdapterDefinition } from "./adapter.js";
export { buildAgentEnvironment, type AgentEnvironmentInput } from "./environment.js";
export { errorMessage, HarnessError, ProcessCleanupError, type HarnessErrorCode } from "./errors.js";
export { probeCli, type ProbeCliInput } from "./probe.js";
export { DEFAULT_STOP_TIMEOUT_MS, describeExit, spawnAgentProcess, type AgentProcess, type ProcessExit, type SpawnAgentProcessInput } from "./process.js";
export { assertNoBypassArgs, checkAttachmentPath, checkStartOptions, type CheckedStartOptions } from "./safety.js";
export { SessionCore } from "./session-core.js";
export { asNumber, asRecord, asString, clip, contentText, parseJsonLine, summarizeToolInput, type JsonRecord } from "./values.js";
export { meetsVersionFloor, parseVersion } from "./version.js";
export type * from "./types.js";
export { runCapturedProcessGroup, runProcessGroup, type CommandResult, type CommandRunner, type CommandRunnerOptions } from "./bounded-process.js";
