import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync, renameSync, type BigIntStats, type StatOptions } from "node:fs";
import files, { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readWorktreeFile, WorktreeFileTooLargeError } from "./worktree-file.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("readWorktreeFile", () => {
  it.skipIf(process.platform === "win32")("rejects a parent replacement between metadata inspection and descriptor open", async () => {
    const repository = await mkdtemp(join(tmpdir(), "diffpanel-descriptor-repo-"));
    const outside = await mkdtemp(join(tmpdir(), "diffpanel-descriptor-outside-"));
    temporaryDirectories.push(repository, outside);
    await mkdir(join(repository, "nested"));
    await writeFile(join(repository, "nested", "value.ts"), "inside\n");
    await writeFile(join(outside, "value.ts"), "outside secret\n");

    await expect(readWorktreeFile(repository, "nested/value.ts", 1_024, {
      async beforeOpen() {
        await rm(join(repository, "nested"), { recursive: true, force: true });
        await symlink(outside, join(repository, "nested"));
      },
    })).rejects.toThrow(/symbolic-link parent|changed during capture/);
  });

  it("bounds reads even when a file grows beyond its initial size", async () => {
    const repository = await mkdtemp(join(tmpdir(), "diffpanel-bounded-read-"));
    temporaryDirectories.push(repository);
    const file = join(repository, "value.ts");
    await writeFile(file, "small\n");

    await expect(readWorktreeFile(repository, "value.ts", 16, {
      async afterOpen() {
        await writeFile(file, "x".repeat(1_024));
      },
    })).rejects.toBeInstanceOf(WorktreeFileTooLargeError);
  });

  it.skipIf(process.platform === "win32")("bounds the UTF-8 bytes of a symlink target", async () => {
    const repository = await mkdtemp(join(tmpdir(), "diffpanel-bounded-link-"));
    temporaryDirectories.push(repository);
    await symlink("é".repeat(40), join(repository, "link.ts"));

    await expect(readWorktreeFile(repository, "link.ts", 64)).rejects.toBeInstanceOf(WorktreeFileTooLargeError);
  });

  it("reads a regular file", async () => {
    const repository = await mkdtemp(join(tmpdir(), "diffpanel-regular-read-"));
    temporaryDirectories.push(repository);
    await writeFile(join(repository, "value.ts"), "inside\n");

    expect((await readWorktreeFile(repository, "value.ts", 16)).toString()).toBe("inside\n");
  });

  it("refuses another file moved to the same path between metadata inspection and descriptor open", async () => {
    const repository = await mkdtemp(join(tmpdir(), "diffpanel-replaced-read-"));
    temporaryDirectories.push(repository);
    const file = join(repository, "value.ts");
    const other = join(repository, "other.ts");
    await writeFile(file, "inside\n");
    await writeFile(other, "other\n");

    await expect(readWorktreeFile(repository, "value.ts", 1_024, { beforeOpen: () => renameSync(other, file) }))
      .rejects.toThrow("Review path changed during capture: value.ts");
  });

  it.skipIf(process.platform === "win32")("refuses a pipe that took the file's place without waiting for a writer", async () => {
    const repository = await mkdtemp(join(tmpdir(), "diffpanel-pipe-read-"));
    temporaryDirectories.push(repository);
    const file = join(repository, "value.ts");
    const pipe = join(repository, "pipe");
    await writeFile(file, "inside\n");
    execFileSync("mkfifo", [pipe]);

    const read = readWorktreeFile(repository, "value.ts", 1_024, { beforeOpen: () => renameSync(pipe, file) })
      .then(() => "read", (error: Error) => error.message);
    const outcome = await Promise.race([read, delay(2_000, "still waiting", { ref: false })]);
    if (outcome === "still waiting") {
      // Lets the waiting open go on, so that a failure here does not hold up the test run.
      const writer = openSync(file, constants.O_RDWR | constants.O_NONBLOCK);
      await read;
      closeSync(writer);
    }

    expect(outcome).toBe("Review path is not a regular file: value.ts");
    // A pipe opens for writing without waiting only while a reader has it open, so this shows that the handle is closed.
    expect(() => closeSync(openSync(file, constants.O_WRONLY | constants.O_NONBLOCK))).toThrow("ENXIO");
  });

  it("refuses a replacement whose file number differs only beyond the precision of a JavaScript number", async () => {
    const repository = await mkdtemp(join(tmpdir(), "diffpanel-large-inode-"));
    temporaryDirectories.push(repository);
    const file = join(repository, "value.ts");
    const other = join(repository, "other.ts");
    await writeFile(file, "inside\n");
    await writeFile(other, "other\n");
    const { lstat } = files;
    const otherInode = (await lstat(other, { bigint: true })).ino;
    const probe = await files.open(other);
    const prototype = Object.getPrototypeOf(probe) as files.FileHandle;
    const { stat } = prototype;
    await probe.close();
    // Gives the two files the numbers 2^60 + 1 and 2^60 + 2, which are the same JavaScript number.
    const enlarge = (metadata: BigIntStats, options?: StatOptions) => {
      const ino = 2n ** 60n + (metadata.ino === otherInode ? 2n : 1n);
      return Object.assign(metadata, { ino: options?.bigint ? ino : Number(ino) });
    };
    const spies = [
      vi.spyOn(files, "lstat").mockImplementation((async (path: string, options?: StatOptions) =>
        enlarge(await lstat(path, { bigint: true }), options)) as never),
      vi.spyOn(prototype, "stat").mockImplementation(async function (this: files.FileHandle, options?: StatOptions) {
        return enlarge(await stat.call(this, { bigint: true }) as BigIntStats, options);
      } as never),
    ];
    syncBuiltinESMExports();
    try {
      expect((await readWorktreeFile(repository, "value.ts", 1_024)).toString()).toBe("inside\n");
      await expect(readWorktreeFile(repository, "value.ts", 1_024, { beforeOpen: () => renameSync(other, file) }))
        .rejects.toThrow("Review path changed during capture: value.ts");
    } finally {
      for (const spy of spies) spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.skipIf(process.platform === "win32")("reports a pipe that took the file's place as a missing file, so that a capture tries again", async () => {
    const repository = await mkdtemp(join(tmpdir(), "diffpanel-pipe-missing-"));
    temporaryDirectories.push(repository);
    const file = join(repository, "value.ts");
    const pipe = join(repository, "pipe");
    await writeFile(file, "inside\n");
    execFileSync("mkfifo", [pipe]);

    await expect(readWorktreeFile(repository, "value.ts", 1_024, { beforeOpen: () => renameSync(pipe, file) }))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a larger file that took the file's place as changed, not as too large", async () => {
    const repository = await mkdtemp(join(tmpdir(), "diffpanel-larger-replacement-"));
    temporaryDirectories.push(repository);
    const file = join(repository, "value.ts");
    const other = join(repository, "other.ts");
    await writeFile(file, "inside\n");
    await writeFile(other, "x".repeat(1_025));

    await expect(readWorktreeFile(repository, "value.ts", 1_024, { beforeOpen: () => renameSync(other, file) }))
      .rejects.toThrow("Review path changed during capture: value.ts");
  });
});
