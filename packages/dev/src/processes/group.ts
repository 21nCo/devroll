import { execFile, spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { classifyLegacyDarwinIdentity, processBirthSignature, processExists, processGroupStatus, processIdentityStatus } from "./identity.js";
import { ProcessError, type OrphanedProcessGroup, type ProcessOwnerIdentity } from "./types.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const execFileAsync = promisify(execFile);
const MAX_ORPHAN_MEMBERS = 20;
const ORPHAN_LIST_TIMEOUT_MS = 2_000;
const PROCESS_ROW = /^\s*(?<pid>\d+)\s+(?<group>\d+)\s+(?<state>\S+)(?:\s+(?<details>.*))?$/;
const DARWIN_PROCESS_DETAILS = /^(?<start>[A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})(?:\s+(?<program>.*))?$/;
const MAX_PID = 2_147_483_647;

/** Only a program name matching the recorded launch may be displayed. */
export async function describeOrphanedGroup(owner: ProcessOwnerIdentity, executable?: string): Promise<OrphanedProcessGroup | undefined> {
  const { pid } = owner;
  if ((process.platform !== "darwin" && process.platform !== "linux") || !Number.isSafeInteger(pid) || pid <= 1) return;
  const darwin = process.platform === "darwin";
  const deadline = performance.now() + ORPHAN_LIST_TIMEOUT_MS;
  const listingFailure: OrphanedProcessGroup = { processGroup: pid, members: [], truncated: false, listingError: "DEVFN_PROCESS_GROUP_LIST_FAILED" };
  const ps = async (args: string[]) => {
    const timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0) throw new Error("Process listing timed out");
    return await execFileAsync("/bin/ps", args, { env: { LC_ALL: "C", TZ: "UTC0" }, timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 });
  };
  if (processExists(pid)) {
    if (!darwin) return; // processExists already recognizes Linux zombies.
    try {
      const { stdout } = await ps(["-p", String(pid), "-o", "stat="]);
      if (!/^[ZX]/.test(stdout.trim()) && processExists(pid)) return;
    } catch (error) {
      if (performance.now() >= deadline || (error instanceof Error && "killed" in error && error.killed === true)) return listingFailure;
      if (processExists(pid)) return;
    }
  }
  const result: OrphanedProcessGroup = { processGroup: pid, members: [], truncated: false };
  const program = executable ? path.basename(executable) : "";
  const showProgram = program && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(program);
  try {
    const columns = darwin ? "pid=,pgid=,stat=,lstart=,ucomm=" : "pid=,pgid=,stat=,comm=";
    const { stdout } = await ps(["-Aww", "-o", columns]);
    for (const line of stdout.trimEnd().split("\n")) {
      const member = PROCESS_ROW.exec(line.trimEnd())?.groups;
      if (!member) throw new Error("Unexpected process listing format");
      const { pid: memberPid, group, state, details = "" } = member;
      const leader = Number(memberPid) === pid;
      if (!leader && Number(group) !== pid) continue;
      const fields = darwin ? DARWIN_PROCESS_DETAILS.exec(details)?.groups : { program: details, start: undefined };
      if (!fields) throw new Error("Missing start time in process listing");
      const { program: observedProgram, start } = fields;
      const exited = /^[ZX]/.test(state);
      if (leader) {
        // A reused PID can already be a zombie while its own group lives on.
        if (!exited) return;
        const birth = darwin ? `darwin-utc:${start}` : await processBirthSignature(pid);
        // Linux can reap the zombie between the ps snapshot and the /proc read.
        if (!birth) return listingFailure;
        const legacyMatch = darwin && owner.birthSignature?.startsWith("darwin:") && classifyLegacyDarwinIdentity(start, owner.startedAt) === "running";
        if (!legacyMatch && birth !== owner.birthSignature) return;
      }
      if (exited) continue;
      if (result.members.length < MAX_ORPHAN_MEMBERS) {
        result.members.push({ pid: Number(memberPid), ...(showProgram && observedProgram === program ? { program } : {}) });
      }
      else result.truncated = true;
    }
    return result.members.length ? result : { ...result, listingError: "DEVFN_PROCESS_GROUP_NOT_VISIBLE" };
  } catch {
    // execFile errors can include raw stdout, so return only a stable code.
    return listingFailure;
  }
}

/** Only an exited leader with an empty group, or a reused leader PID, proves nothing of a group remains. */
export async function processGroupGone(owner: ProcessOwnerIdentity): Promise<boolean> {
  const status = await processGroupStatus(owner.pid, owner.birthSignature, owner.startedAt);
  return status === "exited" || status === "identity-mismatch";
}

type GroupMember = { pid: number; birthSignature: string };

/**
 * Capture membership and birth in the same observation. Callers only use
 * this snapshot if the leader still has its original identity afterwards.
 */
export async function snapshotProcessGroupMembers(group: number): Promise<GroupMember[]> {
  if (process.platform !== "darwin" && process.platform !== "linux") return [];
  const darwin = process.platform === "darwin";
  const listing = execFileAsync("/bin/ps", ["-Aww", "-o", darwin ? "pid=,pgid=,stat=,lstart=" : "pid=,pgid=,stat="], {
    env: { LC_ALL: "C", TZ: "UTC0" }, timeout: ORPHAN_LIST_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
  });
  const rows = await listing.then(({ stdout }) => stdout.trimEnd().split("\n").map(line => {
    const row = PROCESS_ROW.exec(line.trimEnd())?.groups;
    if (!row) throw new Error("Unexpected process listing format");
    return row;
  }), async (error: NodeJS.ErrnoException) => {
    if (darwin || error.code !== "ENOENT") throw error;
    // Minimal Linux images may have /proc but no ps.
    return (await readdir("/proc")).filter(name => /^\d+$/.test(name)).map(pid => ({ pid }));
  });
  const members: GroupMember[] = [];
  for (const row of rows) {
    if ("group" in row && (Number(row.group) !== group || /^[ZX]/.test(row.state))) continue;
    const pid = Number(row.pid);
    if (pid <= 1 || pid > MAX_PID || pid === group || pid === listing.child.pid) continue;
    if (darwin) {
      const start = DARWIN_PROCESS_DETAILS.exec("details" in row ? row.details : "")?.groups?.start;
      if (!start) throw new Error("Missing process start time");
      members.push({ pid, birthSignature: `darwin-utc:${start}` });
    } else {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
      });
      if (stat === undefined) continue;
      const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
      if (!stat.includes(")") || !/^\d+$/.test(fields[19] ?? "")) throw new Error("Missing process start time");
      if (Number(fields[2]) === group && !/^[ZX]/.test(fields[0])) members.push({ pid, birthSignature: `linux:${fields[19]}` });
    }
  }
  return members;
}

/** Signal only members whose identity can still be matched individually. */
export async function forceProcessGroupMembers(members: readonly GroupMember[]): Promise<void> {
  for (const member of members) {
    if (await processIdentityStatus(member.pid, member.birthSignature) !== "running") continue;
    try { process.kill(member.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
}

/** During a graceful stop only the caller knows the escalation deadline. */
export async function drainOwnProcessGroup(stopping: () => boolean): Promise<void> {
  for (;;) {
    const members = await snapshotProcessGroupMembers(process.pid).catch(() => undefined);
    if (members?.length === 0) return;
    if (members && !stopping()) await forceProcessGroupMembers(members).catch(() => undefined);
    await delay(50);
  }
}

/** Losing the IPC owner must not abandon an active command or its descendants. */
export async function stopDisconnectedGroup(birthSignature: string): Promise<void> {
  for (;;) {
    if (await processIdentityStatus(process.pid, birthSignature) === "running") {
      await signalProcessGroup(process.pid, true);
      return;
    }
    await delay(50);
  }
}

/** Signal a verified group leader and its group (its process tree on Windows). */
export async function signalProcessGroup(pid: number, force: boolean): Promise<void> {
  if (process.platform !== "win32") {
    try { process.kill(-pid, force ? "SIGKILL" : "SIGTERM"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    return;
  }
  // The system copy, never one found through PATH.
  const systemRoot = process.env.SystemRoot;
  const taskkill = path.win32.join(systemRoot && path.win32.isAbsolute(systemRoot) ? systemRoot : "C:\\Windows", "System32", "taskkill.exe");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(taskkill, ["/pid", String(pid), "/T", ...(force ? ["/F"] : [])], { stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`taskkill exited with ${code}`)));
  });
}

export async function waitForProcessGroupExit(owner: ProcessOwnerIdentity, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await processGroupGone(owner)) return true;
    await delay(50);
  }
  return await processGroupGone(owner);
}

/**
 * Stop a recorded group leader and everything in its group, resolving only
 * once nothing of it remains. A group signal requires a matching leader
 * identity each time. If that leader exits, only previously identified
 * members can be signalled. A live child handle can establish the startup
 * identity for a caller that still owns its unreaped child.
 */
export async function stopProcessGroup(owner: ProcessOwnerIdentity, label: string, timeoutMs: number, options: { ownGroup?: { leaderUnreaped: () => boolean } } = {}): Promise<void> {
  const { pid, startedAt } = owner;
  if (!Number.isInteger(pid) || pid <= 1 || pid > MAX_PID) {
    throw new ProcessError("DEVFN_PROCESS_IDENTITY_UNVERIFIED", `PID ${pid} is invalid for ${label}.`, { pid });
  }
  if (!owner.birthSignature && options.ownGroup?.leaderUnreaped()) {
    const birthSignature = await processBirthSignature(pid);
    if (birthSignature && options.ownGroup.leaderUnreaped()) owner = { ...owner, birthSignature };
  }
  if (await processGroupGone(owner)) return;
  const unverified = (leaderExited: boolean) => new ProcessError("DEVFN_PROCESS_IDENTITY_UNVERIFIED", leaderExited
    ? `${label} (PID ${pid}) exited, but processes remain in its process group ${pid}; DevFn cannot verify they are its own and will not signal them.`
    : `PID ${pid} may still be ${label}, but its identity cannot be verified; the record is stale for signalling.`, { pid });
  const { birthSignature } = owner;
  const identity = () => processIdentityStatus(pid, birthSignature, startedAt);
  const leader = await identity();
  if (leader !== "running") {
    if (await processGroupGone(owner)) return;
    throw unverified(leader === "exited");
  }
  const members = await snapshotProcessGroupMembers(pid).catch(() => []);
  // Re-read the leader immediately before the first signal and before using
  // the snapshot as evidence that the members belonged to this group.
  const verified = await identity();
  if (verified !== "running") {
    if (await processGroupGone(owner)) return;
    throw unverified(verified === "exited");
  }
  try {
    // A graceful request can be refused (Windows console processes accept
    // only a forced taskkill); the wait and forced stop below decide.
    try { await signalProcessGroup(pid, false); }
    catch (error) {
      if (process.platform !== "win32" || await identity() !== "running") throw error;
    }
    if (await waitForProcessGroupExit(owner, timeoutMs)) return;
    const remaining = await identity();
    if (remaining === "running") await signalProcessGroup(pid, true);
    else if (remaining === "exited") await forceProcessGroupMembers(members);
    else if (remaining === "identity-mismatch") return;
    else throw unverified(false);
  } catch (error) {
    if (error instanceof ProcessError) throw error;
    throw new ProcessError("DEVFN_PROCESS_STOP_FAILED", `Unable to stop ${label} (PID ${owner.pid}).`, { pid: owner.pid, cause: error instanceof Error ? error.message : String(error) });
  }
  if (!await waitForProcessGroupExit(owner, 5_000)) {
    throw new ProcessError("DEVFN_PROCESS_STOP_FAILED", `${label} (PID ${owner.pid}) or a process in its group did not exit after forced termination.`, { pid: owner.pid });
  }
}
