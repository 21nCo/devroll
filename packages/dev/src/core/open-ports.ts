import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { DevFnConfig } from "../config/index.js";
import { PS, windowsPowerShell } from "../config/system-programs.js";
import { scanListenerState, type ListenerScanResult } from "../ports/index.js";
import type { ManagedProcess } from "../processes/index.js";

const execFileAsync = promisify(execFile);

/** The check only advises, so a command does not wait longer than this for it. */
const CHECK_LIMIT_MS = 5000;

export function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "::1" || /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

interface ProcessEntry { parent: number; group?: number }

/** Every process with its parent and, where the platform has them, its process group. */
async function readProcessTable(signal?: AbortSignal): Promise<Map<number, ProcessEntry>> {
  const windows = process.platform === "win32";
  const { stdout } = windows
    ? await execFileAsync(windowsPowerShell(), ["-NoProfile", "-Command", 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, signal })
    : await execFileAsync(PS, ["-A", "-o", "pid=,ppid=,pgid="], { timeout: 5000, maxBuffer: 4 * 1024 * 1024, signal });
  const table = new Map<number, ProcessEntry>();
  for (const line of stdout.split("\n")) {
    const [pid, parent, group] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(parent)) table.set(pid, { parent, ...(windows ? {} : { group }) });
  }
  return table;
}

/** Whether a process belongs to the group its owner leads, or descends from the owner. */
function belongsTo(pid: number, owner: number, table: ReadonlyMap<number, ProcessEntry>): boolean {
  const seen = new Set<number>();
  for (let current = pid; current > 1 && !seen.has(current); current = table.get(current)?.parent ?? 0) {
    if (current === owner || table.get(current)?.group === owner) return true;
    seen.add(current);
  }
  return false;
}

const reachableOn = (host: string): string => ["*", "0.0.0.0", "::", "[::]"].includes(host) ? "all network interfaces" : host;

export interface OpenPortCheck { name: string; pid: number; declared: ReadonlyArray<{ port: number; protocol: "tcp" | "udp" }> }

/** One warning for each port a process keeps open beyond loopback without declaring it. */
export async function undeclaredPortWarnings(processes: readonly OpenPortCheck[], scan: ListenerScanResult, signal?: AbortSignal): Promise<string[]> {
  if (!processes.length) return [];
  const names = processes.map((item) => item.name).join(", ");
  const warnings = (["tcp", "udp"] as const).filter((protocol) => !scan.inspection[protocol])
    .map((protocol) => `Undeclared ${protocol.toUpperCase()} ports of ${names} could not be checked: the listeners of this machine could not be read.`);
  // A connected UDP socket belongs to an outgoing request and takes packets from its peer only.
  const open = scan.listeners.filter((listener) => listener.source === "os" && listener.pid !== undefined && !listener.connected && !isLoopbackHost(listener.host));
  if (!open.length) return warnings;
  let table: Map<number, ProcessEntry>;
  try { table = await readProcessTable(signal); }
  catch { return [...warnings, `Undeclared ports of ${names} could not be checked: the processes of this machine could not be read.`]; }
  for (const { name, pid, declared } of processes) {
    const undeclared = open.filter((listener) => !declared.some((item) => item.port === listener.port && item.protocol === listener.protocol) && belongsTo(listener.pid!, pid, table));
    const hosts = new Map<string, Set<string>>();
    for (const listener of undeclared) {
      const port = `${listener.protocol.toUpperCase()} port ${listener.port}`;
      hosts.set(port, (hosts.get(port) ?? new Set()).add(reachableOn(listener.host)));
    }
    for (const [port, on] of hosts) {
      warnings.push(`Process ${name} keeps ${port} open on ${[...on].join(", ")}, and the manifest does not declare that port for it. Other devices on your network may be able to reach it. Bind it to 127.0.0.1, or declare the port and its exposure.`);
    }
  }
  return warnings;
}

/**
 * The warnings for the running processes of a lifecycle. A public process that
 * names no port declares its exposure as a whole, so it is left out. The check ends its reads after `limitMs`
 * and when `cancel` aborts.
 */
export async function lifecyclePortWarnings(config: DevFnConfig, processes: readonly Pick<ManagedProcess, "name" | "pid">[], allocations: ReadonlyArray<{ service: string; port: number }>, cancel?: AbortSignal, limitMs = CHECK_LIMIT_MS): Promise<string[]> {
  const checks = processes.flatMap(({ name, pid }): OpenPortCheck[] => {
    const spec = config.processes?.[name];
    if (!spec || (spec.exposure === "public" && !spec.ports?.length)) return [];
    const declared = (spec.ports ?? []).flatMap((port) => {
      const allocation = allocations.find((item) => item.service === port);
      return allocation ? [{ port: allocation.port, protocol: config.ports?.[port]?.protocol ?? "tcp" as const }] : [];
    });
    return [{ name, pid, declared }];
  });
  if (!checks.length) return [];
  const limit = AbortSignal.timeout(limitMs);
  const signal = cancel ? AbortSignal.any([cancel, limit]) : limit;
  return await undeclaredPortWarnings(checks, await scanListenerState(false, signal), signal);
}
