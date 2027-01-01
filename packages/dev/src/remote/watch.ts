import { watch, type FSWatcher } from "node:fs";
import type { RemoteSourceWatch } from "./sync.js";

type OpenWatch = (
  root: string, changed: (event: string, filename: string | null) => void,
) => Pick<FSWatcher, "close" | "on">;

const openWatch: OpenWatch = (root, changed) => watch(root, { recursive: true, encoding: "utf8" }, changed);

export function watchRemoteSource(root: string, affectsSource: (filename: string) => boolean, open = openWatch): RemoteSourceWatch {
  return (notify) => {
    let active: ReturnType<OpenWatch> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let recovering = false;

    function failed() {
      const previous = active;
      active = undefined;
      previous?.close();
      if (!recovering) notify("unhealthy");
      recovering = true;
      retry = setTimeout(connect, 500);
    }

    function connect() {
      if (closed) return;
      try {
        const handle = open(root, (_event, filename) => {
          if (active !== handle || closed) return;
          if (!filename) notify("overflow");
          else if (affectsSource(filename)) notify("change");
        });
        active = handle;
        handle.on("error", () => {
          if (active === handle && !closed) failed();
        });
      } catch {
        failed();
        return;
      }
      if (recovering) notify("healthy");
      recovering = false;
    }

    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      active?.close();
    };
  };
}
