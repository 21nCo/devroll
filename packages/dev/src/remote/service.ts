import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { Machine, ServiceApplyOptions, ServiceStatus } from "@runfn/core";
import { DevFnError } from "../core/types.js";
import { RemoteStartupError } from "./startup-error.js";

export interface RemoteSettings {
  revision: string;
  pending?: true;
  installPending?: true;
  installFailedFor?: string;
  generation?: number;
}

export async function reconcileRemoteService(options: {
  revision: string;
  sourceDigest?: string;
  settings?: RemoteSettings;
  current: ServiceStatus;
  generation: number;
  operationId: string;
  installChanged: boolean;
  installAuthorization?: string;
  spec: Omit<ServiceApplyOptions, "generation" | "operationId">;
  apply(request: ServiceApplyOptions): Promise<ServiceStatus>;
  status(): Promise<ServiceStatus>;
  install(): Promise<{ reason: string; exitCode?: number | null }>;
  begin(installing: boolean): Promise<void>;
  save(settings: RemoteSettings): Promise<void>;
  signal: AbortSignal;
}): Promise<ServiceStatus> {
  const { revision, settings, signal } = options;
  let status = options.current;
  async function waitForStart(generation: number): Promise<ServiceStatus> {
    const deadline = Date.now() + 45_000;
    for (;;) {
      signal.throwIfAborted();
      const observed = await options.status();
      if (observed.generation === generation) {
        if (observed.state === "running") return observed;
        if (observed.state === "failed") throw new RemoteStartupError("service");
      }
      if (Date.now() >= deadline) {
        if (observed.generation === generation && observed.state === "starting") {
          throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "The remote service is still starting.");
        }
        throw new RemoteStartupError("service");
      }
      await sleep(100, undefined, { signal });
    }
  }
  if (status.state === "starting" && status.generation !== undefined) {
    status = await waitForStart(status.generation);
  }
  const installing = options.installChanged || settings?.installPending === true;
  const installFailedFor = JSON.stringify([options.installAuthorization ?? options.operationId, options.sourceDigest]);
  if (settings?.installPending && settings.revision === revision && settings.installFailedFor === installFailedFor) {
    throw new RemoteStartupError("install");
  }
  if (!installing && settings?.revision === revision && status.state === "running") {
    if (!settings.pending) return status;
    if (settings.generation === status.generation && settings.generation !== undefined) {
      await options.save({ revision });
      return status;
    }
  }
  const reserved = settings?.generation ?? 0;
  const generation = settings?.revision === revision && reserved > (status.generation ?? 0)
    ? reserved : Math.max(options.generation, status.generation ?? 0, reserved) + 1;
  await options.begin(installing);
  if (installing) {
    const intent = { revision, generation, pending: true, installPending: true } as const;
    await options.save(intent);
    const result = await options.install();
    if (result.reason !== "exited" || result.exitCode !== 0) {
      if (result.reason === "exited") await options.save({ ...intent, installFailedFor });
      throw new RemoteStartupError("install");
    }
  }
  await options.save({ revision, pending: true, generation });
  signal.throwIfAborted();
  await options.apply({ ...options.spec, generation, operationId: `devroll-${options.operationId}-${generation}` });
  const started = await waitForStart(generation);
  await options.save({ revision });
  return started;
}

/** A supervisor response tests SSH without depending on HTTP response time. */
export async function probeRemoteService(
  status: () => Promise<ServiceStatus>, forward?: { port: number; signal: AbortSignal },
): Promise<ServiceStatus> {
  if (forward && !forward.signal.aborted) {
    // RunFn closes the forward when the launch socket cannot be reached. Keep
    // this probe open long enough for that check, without sending HTTP.
    const connection = createConnection({ ...forward, host: "127.0.0.1" });
    connection.on("error", () => {});
    const idle = setTimeout(() => connection.destroy(), 3_900);
    connection.once("close", () => clearTimeout(idle));
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([status(), new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("The remote supervisor did not answer.")), 3_900);
    })]);
  } finally { clearTimeout(timeout); }
}

// RunFn's deletion only unlinks files. Use pinned directory descriptors to
// remove empty former parents without following links or deleting their contents.
const removeEmptyDirectories = `
const fs = require("node:fs");
const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
for (const relative of process.argv.slice(1)) {
  const parts = relative.split("/");
  const leaf = parts.pop();
  const handles = [fs.openSync(".", flags)];
  const at = (name) => "/proc/self/fd/" + handles.at(-1) + "/" + name;
  try {
    for (const part of parts) handles.push(fs.openSync(at(part), flags));
    if (fs.lstatSync(at(leaf)).isDirectory()) fs.rmdirSync(at(leaf));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  } finally { for (const handle of handles.reverse()) fs.closeSync(handle); }
}`;

export async function clearRemoteReplacedDirectories(machine: Machine, paths: readonly string[], signal: AbortSignal) {
  const result = await machine.exec(["node", "-e", removeEmptyDirectories, "--", ...paths], { cwd: ".", signal, timeoutMs: 10_000 });
  if (result.reason !== "exited" || result.exitCode !== 0) {
    throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "The preview could not remove an empty source directory before replacing it with a file. Check for files created by the remote app.");
  }
}
