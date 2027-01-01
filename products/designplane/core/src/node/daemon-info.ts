import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { DATA_DIRECTORY } from "../contract.js";
import { errnoCode } from "./errors.js";

/** What `.designplane/daemon.json` holds while a daemon runs. The port and token change on every start. */
export const daemonInfoSchema = z.object({
  host: z.literal("127.0.0.1"),
  port: z.number().int().min(1).max(65535),
  token: z.string().min(1),
  pid: z.number().int().positive(),
  startedAt: z.string(),
  projectRoot: z.string().min(1),
  /** The dev server known when the file was written; ask `GET /info` for the current one. */
  devServerOrigin: z.string().nullable(),
  version: z.string(),
});
export type DesignplaneDaemonInfo = z.infer<typeof daemonInfoSchema>;

export function dataDirectoryPath(projectRoot: string): string {
  return join(projectRoot, DATA_DIRECTORY);
}

export function daemonFilePath(projectRoot: string): string {
  return join(dataDirectoryPath(projectRoot), "daemon.json");
}

/** The file that opens the canvas of a running daemon, for the project's user only. The daemon writes and removes it. */
export function openFilePath(projectRoot: string): string {
  return join(dataDirectoryPath(projectRoot), "open.html");
}

/** The address a person opens the canvas with. It names the file above and holds no secret. */
export function openFileUrl(projectRoot: string): string {
  return pathToFileURL(openFilePath(projectRoot)).href;
}

/** False only when no process has `pid`; a process owned by another user still counts as alive. */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) !== "ESRCH";
  }
}

/** The running daemon of a project, or null when there is no `daemon.json`, it is unreadable, or its process is gone. */
export async function readDaemonInfo(projectRoot: string): Promise<DesignplaneDaemonInfo | null> {
  let text: string;
  try {
    text = await readFile(daemonFilePath(projectRoot), "utf8");
  } catch {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = daemonInfoSchema.safeParse(json);
  if (!parsed.success || !processExists(parsed.data.pid)) return null;
  return parsed.data;
}
