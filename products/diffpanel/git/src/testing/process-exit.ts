import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Whether a `/proc/<pid>/stat` line describes an ended process: a zombie that its parent has not collected (`Z`) or a
 * dead one (`X`). The state follows the last `)`, because the process name before it can hold spaces and brackets.
 */
export function isEndedStat(stat: string): boolean {
  const state = stat.slice(stat.lastIndexOf(")") + 1).trimStart()[0];
  return state === "Z" || state === "X";
}

/**
 * Whether the process has ended. On Linux, `process.kill(pid, 0)` also succeeds for an ended process that nobody has
 * collected, which some containers never do, so the state comes from `/proc` there.
 */
export function hasProcessEnded(pid: number): boolean {
  try {
    if (process.platform === "linux") return isEndedStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // Reading the file fails with ESRCH when the process is collected after the file was opened.
    if (code === "ESRCH" || (process.platform === "linux" && code === "ENOENT")) return true;
    throw error;
  }
}

export async function waitForProcessExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hasProcessEnded(pid)) return;
    await delay(10);
  }
  throw new Error(`Process ${pid} remained visible after ${timeoutMs}ms.`);
}
