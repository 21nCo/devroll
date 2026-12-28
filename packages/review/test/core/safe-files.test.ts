import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const made = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, mkdir: async (directory: string, options?: object) => {
    made.push(directory);
    // Windows refuses to make a drive's root, also when it exists.
    if (path.dirname(directory) === directory) throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${directory}'`), { code: "EPERM" });
    return await original.mkdir(directory, options);
  } };
});

import { safeDirectory, safeRead, safeWrite } from "../../src/core/safe-files.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

it("makes the directories below a file system's root and never the root", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "reviewfn-safe-files-"))); roots.push(root);
  const directory = path.join(root, "one", "two");
  await safeDirectory(directory);
  expect((await stat(directory)).isDirectory()).toBe(true);
  await safeWrite(path.join(directory, "file"), "text");
  expect((await safeRead(path.join(directory, "file"))).toString("utf8")).toBe("text");
  expect(made).toContain(directory);
  expect(made).not.toContain(path.parse(directory).root);
});
