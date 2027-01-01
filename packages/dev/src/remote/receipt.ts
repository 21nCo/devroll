import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import type { MachineRef } from "@runfn/core";
import type { LifecycleReceipt } from "../core/types.js";
import { DevFnError } from "../core/types.js";
import { LIFECYCLE_LOCK, withInstanceLifecycleLock } from "../core/outputs.js";
import { withFileLock } from "../ports/lock.js";
import { writePrivateJson } from "../proxy/tunnel/state.js";

export interface RemoteRuntimeRecord {
  machine: string;
  registration: string;
  process?: string;
  manifest: string;
  operationId: string;
  ref?: MachineRef;
  createRequested?: true;
  expiresAt?: number;
  sourceDigest?: string;
  generation: number;
  launchId?: string;
  bootId?: string;
  lastRefreshId?: string;
  controller?: { pid: number; birthSignature: string; startedAt: string };
  reason?: string;
  cleanupPending?: true;
  machineStopped?: true;
  routeRemoved?: true;
  notFound?: true;
}

const activeDirectory = (stateDir: string) => path.join(stateDir, "remote-active");
const instancePattern = /^[a-f0-9]{12}$/;

interface ClaimOwnership {
  root: string;
  projectName: string;
  registration: string;
  controller?: RemoteRuntimeRecord["controller"];
  /** The invocation of `controller`, which holds its port lease. Absent in older claims. */
  invocationId?: string;
}

interface MachineClaim {
  machine: string;
  reservation: string;
  ownership?: ClaimOwnership;
}

function claimFile(stateDir: string, instanceId: string) {
  if (!instancePattern.test(instanceId)) throw new DevFnError("DEVFN_RUNTIME_INVALID", "Use the remote preview's instance ID.");
  return path.join(activeDirectory(stateDir), instanceId + ".json");
}

async function ensurePrivateDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const current = await lstat(directory);
  if (!current.isDirectory() || current.uid !== process.getuid?.() || (current.mode & 0o077) !== 0) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Remote machine state directory is not private.");
  }
}

async function readClaim(file: string): Promise<MachineClaim | undefined> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!handle) return;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 16_384 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "Remote machine claim is unreadable.");
    }
    const value = JSON.parse(await handle.readFile("utf8")) as MachineClaim;
    if (typeof value?.machine === "string" && typeof value.reservation === "string") return value;
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Remote machine claim is invalid.");
  } finally { await handle.close(); }
}

export async function machineInUse(stateDir: string, name: string) {
  const directory = activeDirectory(stateDir);
  await ensurePrivateDirectory(directory);
  for (const entry of await readdir(directory)) {
    if (!/^[a-f0-9]{12}\.json$/.test(entry)) continue;
    if ((await readClaim(path.join(directory, entry)))?.machine === name) return true;
  }
  return false;
}

export async function recordMachineClaim(stateDir: string, receipt: LifecycleReceipt, projectName = receipt.projectId) {
  const remote = receipt.remote!;
  await ensurePrivateDirectory(activeDirectory(stateDir));
  const file = claimFile(stateDir, receipt.instanceId);
  const previous = await readClaim(file);
  if (previous && (previous.machine !== remote.machine || previous.reservation !== remote.operationId)) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Another invocation holds the remote machine claim.");
  }
  if (previous && !previous.ownership) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "This claim predates checkout recovery. Check the original checkout and stop the preview there.");
  }
  const ownership = {
    root: receipt.root, projectName, registration: remote.registration,
    ...(remote.controller ? { controller: remote.controller, invocationId: receipt.invocationId }
      : { controller: previous?.ownership?.controller, invocationId: previous?.ownership?.invocationId }),
  };
  await writePrivateJson(file, { machine: remote.machine, reservation: remote.operationId, ownership });
}

export async function readRecoveryClaim(stateDir: string, instanceId: string) {
  const claim = await readClaim(claimFile(stateDir, instanceId));
  if (!claim) throw new DevFnError("DEVFN_RUNTIME_INVALID", "No remote preview claim matches that instance ID.");
  const owner = claim.ownership;
  if (!owner || typeof owner.root !== "string" || !path.isAbsolute(owner.root) || path.dirname(owner.root) === owner.root ||
      typeof owner.projectName !== "string" || typeof owner.registration !== "string") {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "This claim lacks recovery details. Check the original checkout and machine registration.");
  }
  if (owner.controller !== undefined && (!Number.isSafeInteger(owner.controller?.pid) ||
      typeof owner.controller.birthSignature !== "string" || typeof owner.controller.startedAt !== "string")) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "The recorded local helper identity is invalid.");
  }
  if (owner.invocationId !== undefined && typeof owner.invocationId !== "string") {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "The recorded local helper invocation is invalid.");
  }
  return { ...claim, ownership: owner };
}

export async function releaseMachineClaim(stateDir: string, { instanceId, remote }: LifecycleReceipt) {
  if (remote) await releaseClaim(stateDir, instanceId, remote.operationId);
}

export async function releaseClaim(stateDir: string, instanceId: string, operationId: string) {
  const file = claimFile(stateDir, instanceId);
  if ((await readClaim(file))?.reservation !== operationId) return;
  await unlink(file);
}

export async function withMachineClaimLock<T>(stateDir: string, instanceId: string, action: () => Promise<T>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const file = claimFile(stateDir, instanceId);
  await ensurePrivateDirectory(activeDirectory(stateDir));
  return withFileLock(file + ".lock", action, { ...LIFECYCLE_LOCK, signal });
}

export async function withRemoteLock<T>(root: string, instance: string, action: () => Promise<T>, signal?: AbortSignal) {
  return withInstanceLifecycleLock(root, instance, action, signal);
}

export async function writeRemoteInput(file: string, input: unknown) {
  await writePrivateJson(file, input, { requireDirectorySync: true });
}
