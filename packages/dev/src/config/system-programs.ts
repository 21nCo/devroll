import path from "node:path";

/** The system's own process listing. Every macOS release has it here. */
export const PS = "/bin/ps";

/** A program of the Windows system folder. */
export function windowsSystemProgram(...segments: string[]): string {
  const root = process.env.SystemRoot;
  return path.win32.join(root && path.win32.isAbsolute(root) ? root : "C:\\Windows", "System32", ...segments);
}
