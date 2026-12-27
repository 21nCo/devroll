import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { matchesProcessIdentity, processBirthSignature, startedProcessBirthSignature } from "../src/config/process-identity.js";

const execFileAsync = promisify(execFile);

/** Capture the identity while the fixture still owns its spawned child. */
export async function fixtureProcess(child) {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return undefined;
  const birthSignature = await startedProcessBirthSignature(pid);
  if (!birthSignature || child.exitCode !== null || child.signalCode !== null) return undefined;
  return { pid, birthSignature };
}

/** Signal a fixture's recorded process, or its group if it was launched detached. */
export async function signalFixtureProcess(owner, signal, group = false) {
  if (!owner?.birthSignature || !await matchesProcessIdentity(owner.pid, owner.birthSignature)) return false;
  try { return process.kill(group && process.platform !== "win32" ? -owner.pid : owner.pid, signal); }
  catch (error) { if (error?.code !== "ESRCH") throw error; return false; }
}

/** Capture original members while the detached leader still identifies the group. */
export async function fixtureGroupMembers(owner) {
  if (!owner?.birthSignature || !await matchesProcessIdentity(owner.pid, owner.birthSignature)) return [];
  const list = async () => {
    const { stdout } = await execFileAsync("/bin/ps", ["-A", "-o", "pid=,pgid="], { timeout: 5_000 });
    return new Set(stdout.trim().split("\n").map(line => line.trim().split(/\s+/).map(Number))
      .filter(([pid, group]) => pid > 1 && pid !== owner.pid && group === owner.pid)
      .map(([pid]) => pid));
  };
  const members = [];
  for (const pid of await list()) {
    const birthSignature = await processBirthSignature(pid);
    if (birthSignature) members.push({ pid, birthSignature });
  }
  const remaining = await list();
  return await matchesProcessIdentity(owner.pid, owner.birthSignature) ? members.filter(member => remaining.has(member.pid)) : [];
}

/** Force-stop a spawned test child process and wait for it to exit. */
export async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

/** Spawn a minimal Node child process that stays alive until stopped, registering teardown if given. */
export function spawnSleeper(registerCleanup, script = "setInterval(() => {}, 1000)") {
  const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
  if (registerCleanup) registerCleanup(() => stopChild(child));
  return child;
}
