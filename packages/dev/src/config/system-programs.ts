import { existsSync } from "node:fs";
import path from "node:path";

const SYSTEM_FOLDERS = ["/bin", "/usr/bin", "/sbin", "/usr/sbin", "/run/current-system/sw/bin"];

/** A program that belongs to the system, by its full path. PATH is never asked. */
export function systemProgram(name: "ps" | "lsof" | "netstat" | "ls" | "chmod" | "mount"): string {
  if (process.platform === "win32") return windowsSystemProgram(`${name}.exe`);
  return SYSTEM_FOLDERS.map((folder) => path.join(folder, name)).find((file) => existsSync(file)) ?? path.join("/usr/bin", name);
}

/** The system's own process listing. */
export const PS = systemProgram("ps");

/** A program of the Windows system folder. */
export function windowsSystemProgram(...segments: string[]): string {
  const root = process.env.SystemRoot;
  return path.win32.join(root && path.win32.isAbsolute(root) ? root : "C:\\Windows", "System32", ...segments);
}

export const windowsPowerShell = (): string => windowsSystemProgram("WindowsPowerShell", "v1.0", "powershell.exe");
