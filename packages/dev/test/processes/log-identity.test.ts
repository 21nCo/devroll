import type { BigIntStats, Stats } from "node:fs";
import { link, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { prepareProcessLog } from "../../src/processes/supervisor.js";

// File numbers as large as some filesystems give them: the open log and the log's name get two neighbours, which one JavaScript number stands for.
const opened = 2n ** 60n;
const { numbered } = vi.hoisted(() => ({
  numbered: <T extends Stats | BigIntStats>(info: T, ino: bigint): T => Object.assign(info, { ino: typeof info.ino === "bigint" ? ino : Number(ino) }),
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, fstatSync: (fd: number, options?: { bigint?: boolean }) => numbered(fs.fstatSync(fd, options), opened) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, lstat: async (file: string, options?: { bigint?: boolean }) => numbered(await fs.lstat(file, options), opened + 1n) };
});

it("keeps a log name that leads to another file than the opened one", async () => {
  expect(Number(opened)).toBe(Number(opened + 1n));
  const root = await mkdtemp(path.join(tmpdir(), "devfn-log-identity-"));
  try {
    const other = path.join(root, "other.log"), logPath = path.join(root, "app.log");
    await writeFile(other, "another runtime's log\n", "utf8");
    await link(other, logPath);
    await expect(prepareProcessLog(logPath, true)).rejects.toThrow(/keeps gaining other hard links/);
    expect((await stat(logPath)).nlink).toBe(2);
    expect(await readFile(logPath, "utf8")).toBe("another runtime's log\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});
