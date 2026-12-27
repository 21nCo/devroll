import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startReviewDaemon } from "./index.js";

let home: string;
let stderr: string;
let listeners: ReturnType<typeof process.stderr.listeners>;

type Written = (error?: Error | null) => void;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-close-errors-"));
  stderr = "";
  listeners = process.stderr.listeners("error");
  vi.spyOn(process.stderr, "write").mockImplementation((text, written?: unknown) => {
    stderr += String(text);
    (written as Written | undefined)?.();
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const listener of process.stderr.listeners("error")) {
    if (!listeners.includes(listener)) process.stderr.off("error", listener as () => void);
  }
  await rm(home, { recursive: true, force: true });
});

/** Closes the real store, so that no handle stays open, and then fails with `error`. */
function failStoreClose(error: unknown) {
  const close = ReviewStore.prototype.close;
  return vi.spyOn(ReviewStore.prototype, "close").mockImplementation(async function (this: ReviewStore) {
    await close.call(this);
    throw error;
  });
}

it("reports the callback's error and names the store's on stderr when both fail", async () => {
  const closeStore = failStoreClose(new Error("store failed (test)\n  second line (test)"));
  const daemon = await startReviewDaemon({
    home, port: 0, assets: join(home, "web"), onClose: () => Promise.reject(new Error("callback failed (test)")),
  });
  await expect(daemon.close()).rejects.toThrow("callback failed (test)");
  expect(stderr).toBe("diffpanel: closing also failed: Error: store failed (test) second line (test)\n");
  expect(process.stderr.listeners("error")).toEqual(listeners);
  expect(closeStore).toHaveBeenCalledTimes(1);
});

it.each(["\r\n", "\v", "\f", "\u001c", "\u001d", "\u001e", "\u0085", "\u2028", "\u2029"])("keeps the store's error on one line across the line break %j", async (lineBreak) => {
  const closeStore = failStoreClose(new Error(`store failed (test)${lineBreak}second line (test)`));
  const daemon = await startReviewDaemon({
    home, port: 0, assets: join(home, "web"), onClose: () => Promise.reject(new Error("callback failed (test)")),
  });
  await expect(daemon.close()).rejects.toThrow("callback failed (test)");
  expect(stderr).toBe("diffpanel: closing also failed: Error: store failed (test) second line (test)\n");
  expect(closeStore).toHaveBeenCalledTimes(1);
});

it("reports the store's error when only the store fails", async () => {
  const closeStore = failStoreClose(new Error("store failed (test)"));
  const daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web"), onClose: () => Promise.resolve() });
  await expect(daemon.close()).rejects.toThrow("store failed (test)");
  expect(stderr).toBe("");
  expect(closeStore).toHaveBeenCalledTimes(1);
});

it("still reports the callback's error when the store's cannot be shown as text", async () => {
  const closeStore = failStoreClose(Object.create(null));
  const daemon = await startReviewDaemon({
    home, port: 0, assets: join(home, "web"), onClose: () => Promise.reject(new Error("callback failed (test)")),
  });
  await expect(daemon.close()).rejects.toThrow("callback failed (test)");
  expect(stderr).toBe("diffpanel: closing also failed: an error that cannot be shown as text\n");
  expect(closeStore).toHaveBeenCalledTimes(1);
});

it("still reports the callback's error when stderr cannot be written", async () => {
  const closeStore = failStoreClose(new Error("store failed (test)"));
  const daemon = await startReviewDaemon({
    home, port: 0, assets: join(home, "web"), onClose: () => Promise.reject(new Error("callback failed (test)")),
  });
  const write = vi.mocked(process.stderr.write).mockImplementation(() => { throw new Error("stderr failed (test)"); });
  await expect(daemon.close()).rejects.toThrow("callback failed (test)");
  expect(write).toHaveBeenCalledWith("diffpanel: closing also failed: Error: store failed (test)\n", expect.any(Function));
  expect(closeStore).toHaveBeenCalledTimes(1);
});

it("still reports the callback's error when listening on stderr fails", async () => {
  const closeStore = failStoreClose(new Error("store failed (test)"));
  const daemon = await startReviewDaemon({
    home, port: 0, assets: join(home, "web"), onClose: () => Promise.reject(new Error("callback failed (test)")),
  });
  const refuse = vi.fn((event: string | symbol) => {
    if (event === "error") throw new Error("listener refused (test)");
  });
  process.stderr.on("newListener", refuse);
  try {
    await expect(daemon.close()).rejects.toThrow("callback failed (test)");
  } finally {
    process.stderr.off("newListener", refuse);
  }
  expect(refuse).toHaveBeenCalledWith("error", expect.any(Function));
  expect(closeStore).toHaveBeenCalledTimes(1);
});

it("still reports the callback's error when the stderr pipe turns out to be closed", async () => {
  const closeStore = failStoreClose(new Error("store failed (test)"));
  const daemon = await startReviewDaemon({
    home, port: 0, assets: join(home, "web"), onClose: () => Promise.reject(new Error("callback failed (test)")),
  });
  // As Node does it: write() returns, then the callback gets the error, then the stream emits it.
  let emitted: Promise<boolean> | undefined;
  vi.mocked(process.stderr.write).mockImplementation((_text, written?: unknown) => {
    emitted = new Promise((resolve, reject) => {
      setImmediate(() => {
        const error = new Error("write EPIPE (test)");
        (written as Written | undefined)?.(error);
        // Without a listener, emit throws the error, which would end the process.
        try { resolve(process.stderr.emit("error", error)); } catch (thrown) { reject(thrown); }
      });
    });
    return true;
  });
  await expect(daemon.close()).rejects.toThrow("callback failed (test)");
  await expect(emitted).resolves.toBe(true);
  expect(closeStore).toHaveBeenCalledTimes(1);
});
