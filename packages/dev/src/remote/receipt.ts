import { lstat, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import type { MachineRef } from "@runfn/core";
import type { LifecycleReceipt } from "../core/types.js";
import { DevFnError } from "../core/types.js";
import { writeRuntimeEnvFile } from "../core/runtime.js";
import { withInstanceLifecycleLock } from "../core/outputs.js";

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
  notFound?: true;
}

const activeDirectory = (stateDir: string) => path.join(stateDir, "remote-active");

async function ensurePrivateDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const current = await lstat(directory);
  if (!current.isDirectory() || current.uid !== process.getuid?.() || (current.mode & 0o077) !== 0) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Remote machine state directory is not private.");
  }
}

async function readClaim(file: string): Promise<{ machine: string; reservation: string } | undefined> {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return;
  if (!info.isFile() || info.size > 4096 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Remote machine claim is unreadable.");
  }
  const value = JSON.parse(await readFile(file, "utf8")) as { machine: string; reservation: string };
  if (typeof value.machine !== "string" || typeof value.reservation !== "string") {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Remote machine claim is invalid.");
  }
  return value;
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

export async function recordMachineClaim(stateDir: string, receipt: LifecycleReceipt) {
  const remote = receipt.remote!;
  const directory = activeDirectory(stateDir);
  await ensurePrivateDirectory(directory);
  const file = path.join(directory, receipt.instanceId + ".json");
  const previous = await readClaim(file);
  if (previous) {
    if (previous.machine === remote.machine && previous.reservation === remote.operationId) return;
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Another invocation holds the remote machine claim.");
  }
  const claim = await open(file, "wx", 0o600);
  try {
    await claim.writeFile(JSON.stringify({ machine: remote.machine, reservation: remote.operationId }));
  } finally { await claim.close(); }
}

export async function releaseMachineClaim(stateDir: string, receipt: LifecycleReceipt) {
  const file = path.join(activeDirectory(stateDir), receipt.instanceId + ".json");
  if ((await readClaim(file))?.reservation !== receipt.remote?.operationId) return;
  await unlink(file);
}

export async function withRemoteLock<T>(root: string, instance: string, action: () => Promise<T>, signal?: AbortSignal) {
  return withInstanceLifecycleLock(root, instance, () => {
    signal?.throwIfAborted();
    return action();
  });
}

export async function writeRemoteInput(file: string, input: unknown) {
  await writeRuntimeEnvFile(file, JSON.stringify(input), 0o600);
}
