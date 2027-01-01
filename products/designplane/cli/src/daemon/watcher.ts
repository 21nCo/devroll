import { watch, type FSWatcher } from "node:fs";

const DEBOUNCE_MS = 120;
const RETRY_MS = 2000;

export interface DirectoryWatcher {
  close(): void;
}

/**
 * Calls `onChange` shortly after anything under `directory` changes. A directory that does not exist yet, or stops
 * existing, is looked for again every two seconds, and its appearance counts as a change.
 */
export function watchDirectory(directory: string, onChange: () => void): DirectoryWatcher {
  let watcher: FSWatcher | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const changed = () => {
    clearTimeout(debounce);
    debounce = setTimeout(onChange, DEBOUNCE_MS);
    debounce.unref();
  };
  const later = () => {
    watcher?.close();
    watcher = undefined;
    if (closed) return;
    retry = setTimeout(() => start(true), RETRY_MS);
    retry.unref();
  };
  function start(announce: boolean): void {
    if (closed) return;
    try {
      watcher = watch(directory, { recursive: true, persistent: false }, changed);
      watcher.on("error", later);
      if (announce) changed();
    } catch {
      later();
    }
  }

  start(false);
  return {
    close() {
      closed = true;
      clearTimeout(debounce);
      clearTimeout(retry);
      watcher?.close();
    },
  };
}
