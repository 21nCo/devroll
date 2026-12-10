import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { syncDirectory } from "./daemon-file.js";
import { startOwnedLocalDaemon, type LocalDaemonInfo, type RunningLocalDaemon, type StartLocalDaemonOptions } from "./daemon.js";

const LOCK_TIMEOUT_MS = 1000;

/** Starts a loopback daemon with an exclusive lifetime lock independent of daemon.json. */
export async function startLocalDaemon<Route, Info extends LocalDaemonInfo>(
  options: StartLocalDaemonOptions<Route, Info>,
): Promise<RunningLocalDaemon<Info>> {
  const { PortRegistryError, withFileLock } = await import("@devfn/ports");
  const lockPath = join(options.dataDirectory, "daemon.lock");
  let resolveStarted!: (daemon: RunningLocalDaemon<Info>) => void;
  let rejectStarted!: (error: unknown) => void;
  const started = new Promise<RunningLocalDaemon<Info>>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  let acquired = false;
  const lock = withFileLock(lockPath, async () => {
    acquired = true;
    const daemon = await startOwnedLocalDaemon({
      ...options,
      fileOwner: {
        async stage(data, mode) {
          // A staged record shares the discovery file's filesystem and is reclaimed with the lock.
          const path = join(lockPath, `daemon-${randomUUID()}.tmp`);
          await writeFile(path, data, { flag: "wx", mode, flush: true });
          return { path, cleanup: () => rm(path, { force: true }) };
        },
        removeFile: (path) => rm(path, { force: true }),
        syncDirectory,
        tokenFromInfo(info) {
          const token = (info as { token?: unknown } | null)?.token;
          return typeof token === "string" ? token : undefined;
        },
      },
    });
    resolveStarted({
      ...daemon,
      closed: lock,
      async close() {
        try {
          await daemon.close();
        } finally {
          await lock;
        }
      },
    });
    // Keep the SDK's lock callback active through server drain and discovery file removal.
    await daemon.closed;
  }, { timeoutMs: LOCK_TIMEOUT_MS, staleMs: 0 });

  void lock.catch((error: unknown) => {
    if (!acquired && error instanceof PortRegistryError && error.code === "DEVFN_REGISTRY_LOCK_TIMEOUT") {
      rejectStarted(Object.assign(new Error(`${options.name} daemon is already starting or running`, { cause: error }), { code: "EEXIST" }));
    } else {
      rejectStarted(error);
    }
  });
  return started;
}
