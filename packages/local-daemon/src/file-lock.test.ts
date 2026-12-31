import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lockClaimPath, lockFile, lockPathOf } from "./file-lock.js";

let directory: string;
let file: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "devroll-file-lock-"));
  file = join(directory, "shared.json");
});
afterEach(() => rm(directory, { recursive: true, force: true }));

class Busy extends Error {
  constructor(readonly lockPath: string) {
    super(`${lockPath} is held`);
  }
}

const take = (waitMs = 5000) => lockFile(file, { waitMs, busy: (lockPath) => new Busy(lockPath) });
const lock = () => lockPathOf(file);
/** The pid of a process that has ended. */
const endedPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
/** The process that started this one runs for as long as the test does. */
const heldByAnother = () => JSON.stringify({ pid: process.ppid, token: "held" });

describe("a file's lock", () => {
  it("is this process's until it is released, and leaves nothing behind", async () => {
    const release = await take();
    expect(JSON.parse(await readFile(lock(), "utf8"))).toEqual({ pid: process.pid, token: expect.stringMatching(/^[0-9a-f]{24}$/) });
    expect(await readdir(directory)).toEqual(["shared.json.lock"]);
    await release();
    expect(await readdir(directory)).toEqual([]);
  });

  it("lets one caller at a time in, also callers of this process", async () => {
    let inside = 0;
    let most = 0;
    const order: number[] = [];
    await Promise.all(Array.from({ length: 8 }, async (_unused, index) => {
      const release = await take();
      inside += 1;
      most = Math.max(most, inside);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(index);
      inside -= 1;
      await release();
    }));
    expect(most).toBe(1);
    expect(order).toHaveLength(8);
    expect(await readdir(directory)).toEqual([]);
  });

  it("takes over a lock whose process is gone, is not a lock, or was left by an earlier process with this pid", async () => {
    for (const stale of [JSON.stringify({ pid: endedPid(), token: "gone" }), "not a lock", "", JSON.stringify({ pid: process.pid, token: "earlier-process" })]) {
      await writeFile(lock(), stale);
      const release = await take(60);
      expect(await readFile(lock(), "utf8")).not.toBe(stale);
      await release();
      expect(await readdir(directory)).toEqual([]);
    }
  });

  it("lets one caller at a time take over a stale lock", async () => {
    await writeFile(lock(), JSON.stringify({ pid: endedPid(), token: "gone" }));
    let inside = 0;
    let most = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      const release = await take();
      inside += 1;
      most = Math.max(most, inside);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inside -= 1;
      await release();
    }));
    expect(most).toBe(1);
    expect(await readdir(directory)).toEqual([]);
  });

  it("gets past the claim of a process that ended while it took a stale lock over", async () => {
    const stale = JSON.stringify({ pid: endedPid(), token: "gone" });
    await writeFile(lock(), stale);
    await writeFile(lockClaimPath(lock(), stale), JSON.stringify({ pid: endedPid(), token: "gone-too" }));
    await (await take(60))();
    expect(await readdir(directory)).toEqual([]);
  });

  it("never takes a running process's lock, however old it is: it waits, then fails with the caller's error", async () => {
    const held = heldByAnother();
    await writeFile(lock(), held);
    await expect(take(60)).rejects.toMatchObject({ lockPath: lock() });
    expect(await readFile(lock(), "utf8")).toBe(held);
    expect(await readdir(directory)).toEqual(["shared.json.lock"]);
  });

  it("goes on once a running process's lock is released", async () => {
    await writeFile(lock(), heldByAnother());
    const taking = take();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await rm(lock());
    await (await taking)();
    expect(await readdir(directory)).toEqual([]);
  });

  it("releases only its own lock, not one made after a person deleted it", async () => {
    const release = await take();
    const later = heldByAnother();
    await rm(lock());
    await writeFile(lock(), later);
    await release();
    expect(await readFile(lock(), "utf8")).toBe(later);
  });

  it("names a claim after the stale lock and every claim on it that was abandoned", () => {
    const first = lockClaimPath("/x/a.lock", "stale");
    expect(first).toMatch(/^\/x\/a\.lock\.[0-9a-f]{32}\.claim$/);
    expect(lockClaimPath("/x/a.lock", "stale")).toBe(first);
    expect(new Set([first, lockClaimPath("/x/a.lock", "other"), lockClaimPath("/x/a.lock", "stale", ["one"]), lockClaimPath("/x/a.lock", "stale", ["one", "two"])]).size).toBe(4);
  });
});
