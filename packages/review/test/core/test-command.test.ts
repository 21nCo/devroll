import { expect, it } from "vitest";
import { displayStoredReport, displayTestCommand, runSecrets, verifyConfiguredTests, type PanelReport, type ReviewReport } from "../../src/core/index.js";
import { assignedValue, environmentValue, flagValue, passedReceipts, receiptEnvironment, receiptLog, shownCommands, testCommands, testValues } from "../fixtures/test-receipts.js";

const head = "b".repeat(40);
const secrets = runSecrets([], receiptEnvironment);
const store = { get: async () => receiptLog };
const shown = (commands: readonly string[][]) => passedReceipts(commands, head)
  .map(receipt => ({ ...receipt, command: displayTestCommand(receipt.command, secrets) }));

it("shows a command in the same form each time and keeps the arguments of one without credentials", () => {
  const commands = testCommands.map(command => displayTestCommand(command, secrets));
  expect(commands.map(command => command.join(" "))).toEqual(shownCommands);
  expect(commands[3]).toEqual(testCommands[3]);
  expect(commands.map(command => displayTestCommand(command, secrets))).toEqual(commands);
});

it("accepts the receipts of the configured commands only", async () => {
  const receipts = shown(testCommands);
  await expect(verifyConfiguredTests(testCommands, receipts, head, store, secrets)).resolves.toBe(true);
  for (const [index, command] of [
    [0, ["fixture-test", "--api-key", assignedValue, "--verbose"]],
    [1, ["fixture-test", `--password=${flagValue}`]],
    [2, ["fixture-test", flagValue]],
    [3, ["fixture-test", "--grep", "other argument"]],
  ] as const) {
    const changed = testCommands.map((item, position) => position === index ? [...command] : item);
    await expect(verifyConfiguredTests(testCommands, shown(changed), head, store, secrets)).resolves.toBe(false);
    const relabeled = receipts.map((item, position) => position === index ? { ...item, command: ["other"] } : item);
    await expect(verifyConfiguredTests(testCommands, relabeled, head, store, secrets)).resolves.toBe(false);
  }
});

it("tells apart two commands with one display form", async () => {
  const [first, second] = [flagValue, assignedValue].map(value => ["fixture-test", "--api-key", value]);
  expect(displayTestCommand(first)).toEqual(displayTestCommand(second));
  await expect(verifyConfiguredTests([first], shown([second]), head, store, secrets)).resolves.toBe(false);
  await expect(verifyConfiguredTests([first, second], shown([second, first]), head, store, secrets)).resolves.toBe(false);
});

it("shows a stored command the same way again", () => {
  for (const command of [...testCommands, ["fixture-test", `--password=${assignedValue}`, "--api-key", flagValue, "--verbose"], ["fixture-test", "--api-key", "test value", "--verbose"]]) {
    const report = { tests: passedReceipts([command], head) } as ReviewReport;
    const once = displayStoredReport(report, secrets);
    expect(once.tests[0].command).toEqual(displayTestCommand(command, secrets));
    expect(displayStoredReport(once, secrets)).toEqual(once);
  }
});

it("shows the commands of a stored report without changing the report", () => {
  const tests = passedReceipts(testCommands, head);
  const single = { tests } as ReviewReport;
  const panel = { kind: "reviewfn-panel", gateReceipts: tests, requirementsReport: single } as PanelReport;
  const before = JSON.stringify(panel);
  const report = displayStoredReport(panel, secrets);
  for (const receipts of [displayStoredReport(single, secrets).tests, report.gateReceipts, report.requirementsReport!.tests]) {
    expect(receipts.map(receipt => receipt.command.join(" "))).toEqual(shownCommands);
    expect(receipts).toEqual(tests.map((receipt, index) => ({ ...receipt, command: receipts[index].command })));
  }
  for (const value of testValues) expect(JSON.stringify(report)).not.toContain(value);
  expect(JSON.stringify(panel)).toBe(before);
  expect(before).toContain(environmentValue);
});
