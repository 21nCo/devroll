import type { LocalDaemonInfo } from "./daemon.js";

type DaemonAddress = Pick<LocalDaemonInfo, "host" | "port">;

/** The origin of pages the daemon serves itself. */
export function daemonOrigin(info: DaemonAddress): string {
  return `http://${info.host}:${info.port}`;
}
