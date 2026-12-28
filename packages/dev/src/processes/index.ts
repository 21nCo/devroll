import { fileURLToPath } from "node:url";

export const processGroupLeaderArgs = [fileURLToPath(new URL("./wrapper.js", import.meta.url)), "--group"] as const;

export { createProcessEnvironment, resolveAdapterCommand } from "./adapters.js";
export { classifyProcessIdentity, matchesProcessIdentity, processBirthSignature, processExists, processGroupStatus, processIdentityStatus, startedProcessBirthSignature, type ProcessGroupStatus, type ProcessIdentityStatus } from "./identity.js";
export { forceProcessGroupMembers, signalProcessGroup, snapshotProcessGroupMembers, stopProcessGroup } from "./group.js";
export { checkReadinessNow, resolveHttpReadinessUrl, waitForReadiness, type ReadinessInput } from "./readiness.js";
export { gatedLauncherStatus, runGatedCommand, stopGatedLauncher, type GatedCommandOptions, type GatedCommandRunner } from "./gated.js";
export { createStreamingRedactor, type StreamingRedactor } from "./redaction.js";
export { ProcessSupervisor, processLogsDirectory, readProcessLog } from "./supervisor.js";
export * from "./types.js";
