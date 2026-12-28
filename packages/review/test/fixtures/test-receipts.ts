import { sha256, type TestReceipt } from "../../src/core/index.js";

export const receiptLog = Buffer.from("fixture log");
const digest = sha256(receiptLog);

/** Test values are assembled at run time. */
const testValue = (name: string) => ["test", name, "value"].join("-");
export const flagValue = testValue("flag");
export const assignedValue = testValue("assigned");
export const environmentValue = testValue("environment");
export const receiptEnvironment = { FIXTURE_TOKEN: environmentValue };
export const testValues = [flagValue, assignedValue, environmentValue];

export const testCommands = [
  ["fixture-test", "--api-key", flagValue, "--verbose"],
  ["fixture-test", `--password=${assignedValue}`],
  ["fixture-test", environmentValue],
  ["fixture-test", "--grep", "literal argument"],
];
export const shownCommands = [
  "fixture-test --api-key [REDACTED] --verbose",
  "fixture-test --password=[REDACTED]",
  "fixture-test [REDACTED]",
  "fixture-test --grep literal argument",
];

/** Commands in the place of the first one: another program, a changed argument, and one with the same display form. */
export const refusedCommands = [
  ["other-test"],
  ["fixture-test", "--api-key", flagValue, "--quiet"],
  ["fixture-test", "--api-key", assignedValue, "--verbose"],
];

/** The receipts of passed commands, as the execution adapter returns them. */
export function passedReceipts(commands: readonly string[][], commit: string): TestReceipt[] {
  return commands.map((command, index) => ({
    id: `test-${index}-${sha256(JSON.stringify(command)).slice(0, 12)}`, command: [...command], cwd: ".", commit,
    startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z", runtimeMs: 1000, exitCode: 0, signal: null,
    canceled: false, timedOut: false, stdoutArtifact: `test-stdout-${digest}`, stderrArtifact: `test-stderr-${digest}`,
    stdoutDigest: digest, stderrDigest: digest, limitations: [],
  }));
}
