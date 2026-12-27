import type { ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { processGroupStatus, processIdentityStatus } from "@devroll/dev/processes";

/**
 * Keep the POSIX group leader alive until the command reports its exit. Once a leader is
 * reaped even a group without a leader could belong to a later incarnation of that PID.
 * The command inherits the three pipes directly. Only the leader has the private channel.
 */
export const GROUP_LEADER = String.raw`
const { spawn } = require("node:child_process");
process.on("SIGTERM", () => {});
process.on("disconnect", () => process.exit(1));
process.once("message", ({ command, args, env }) => {
  const failed = error => process.send({ error: { message: error.message, code: error.code, errno: error.errno, syscall: error.syscall, path: error.path } }, () => process.exit(1));
  try {
    const child = spawn(command, args, { env: Object.assign(Object.create(null), env), stdio: "inherit" });
    child.once("error", failed);
    child.once("exit", (code, signal) => process.send({ code, signal }));
  } catch (error) { failed(error); }
});
`;

/** Never turn a missing signature, a failed launch or an expired handle into a group signal. */
export async function signalOwnedGroup(child: ChildProcess, pid: number, birth: string | undefined, signal: "SIGTERM" | "SIGKILL", active: () => boolean): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2_147_483_647 || !birth) throw new Error(`Cannot verify command group PID ${pid}.`);
  const identity = await processIdentityStatus(pid, birth);
  if (!active() || identity === "exited" || identity === "identity-mismatch") return false;
  if (identity !== "running" || child.pid !== pid || child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`Cannot verify command group PID ${pid}.`);
  }
  try { return process.kill(-pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}

export async function confirmGroupExit(pid: number, birth: string): Promise<void> {
  const deadline = performance.now() + 5_000;
  do {
    const status = await processGroupStatus(pid, birth);
    if (status === "exited" || status === "identity-mismatch") return;
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(`Could not confirm cleanup of command group PID ${pid}.`);
}
