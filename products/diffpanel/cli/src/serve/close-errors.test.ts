import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startReviewDaemon } from "./index.js";

let home: string;
let stderr: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-close-errors-"));
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((text) => { stderr += String(text); return true; });
});

afterEach(async () => {
  vi.restoreAllMocks();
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
  expect(write).toHaveBeenCalledWith("diffpanel: closing also failed: Error: store failed (test)\n");
  expect(closeStore).toHaveBeenCalledTimes(1);
});
