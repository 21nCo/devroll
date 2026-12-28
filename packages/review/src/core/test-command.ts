import { sha256 } from "./canonical.js";
import type { PanelReport } from "./panel/types.js";
import { collectRunSecrets, redactArgv } from "./redaction.js";
import type { ReviewReport, TestReceipt } from "./types.js";

/** The ID of a command's receipt. It is made from the exact command, so two commands with one display form have two IDs. */
export function testReceiptId(index: number, command: readonly string[]): string {
  return `test-${index}-${sha256(JSON.stringify(command)).slice(0, 12)}`;
}

/** A configured test command as receipts, prompts and reports show it. */
export function displayTestCommand(command: readonly string[], secrets: readonly string[] = []): string[] {
  // The configuration is read in this process, so its values can come from this environment as well.
  return redactArgv(command, [...new Set([...secrets, ...collectRunSecrets(process.env)])]);
}

/** A command that was stored as one display line is read word by word, so showing it again changes nothing. */
function displayStoredCommand(command: string[], secrets: readonly string[]): string[] {
  const line = command.length === 1 && command[0].includes("[REDACTED]");
  return line ? [displayTestCommand(command[0].split(" "), secrets).join(" ")] : displayTestCommand(command, secrets);
}

function displayReceipts<T extends Pick<TestReceipt, "command">>(receipts: T[], secrets: readonly string[]): T[] {
  // A stored single report is not checked against a schema, so keep a malformed list for the reader to reject.
  if (!Array.isArray(receipts)) return receipts;
  return receipts.map(receipt => Array.isArray(receipt?.command)
    ? { ...receipt, command: displayStoredCommand(receipt.command.map(String), secrets) }
    : receipt);
}

/** A stored report with the commands of its test receipts in display form. The stored file is not changed. */
export function displayStoredReport<T extends ReviewReport | PanelReport>(report: T, secrets: readonly string[] = []): T {
  if (typeof report !== "object" || report === null) return report;
  const shown = { ...report } as Partial<ReviewReport & PanelReport>;
  if (shown.tests) shown.tests = displayReceipts(shown.tests, secrets);
  if (shown.gateReceipts) shown.gateReceipts = displayReceipts(shown.gateReceipts, secrets);
  if (shown.requirementsReport) shown.requirementsReport = displayStoredReport(shown.requirementsReport, secrets);
  return shown as T;
}
