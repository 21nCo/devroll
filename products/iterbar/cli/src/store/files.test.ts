import { mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { iterbarPaths } from "@iterbar/core/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileAtomic, renameDirectory, writeFileAtomic } from "./files.js";
import { acquireStoreLock } from "./lock.js";
import { openFeedbackStore } from "./store.js";
import { temporaryProject } from "./test-support/helpers.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

let root: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ root, cleanup } = await temporaryProject());
});

afterEach(async () => {
  vi.mocked(open).mockClear();
  await cleanup();
});

/** Makes the next exclusive creation of a temporary `create-` file fail as if its name were taken. */
async function collideOnce(): Promise<void> {
  const actual = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).open;
  let collided = false;
  vi.mocked(open).mockImplementation(async (path, ...rest) => {
    if (!collided && /[/\\]create-[^/\\]+\.tmp$/.test(String(path))) {
      collided = true;
      throw Object.assign(new Error(`EEXIST: file already exists, open '${String(path)}'`), { code: "EEXIST" });
    }
    return actual(path, ...rest);
  });
}

describe("createFileAtomic", () => {
  it("returns false only when the target exists, not when its temporary name is taken", async () => {
    const target = join(root, "target");
    await writeFile(target, "kept");
    expect(await createFileAtomic(root, target, "new")).toBe(false);
    expect(await readFile(target, "utf8")).toBe("kept");

    const absent = join(root, "absent");
    await collideOnce();
    await expect(createFileAtomic(root, absent, "new")).rejects.toMatchObject({ code: "EEXIST" });
    await expect(stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await createFileAtomic(root, absent, "new")).toBe(true);
    expect(await readFile(absent, "utf8")).toBe("new");
  });

  it("never lets first use succeed without .iterbar/.gitignore", async () => {
    await collideOnce();
    await expect(openFeedbackStore(root)).rejects.toMatchObject({ code: "EEXIST" });
    await expect(stat(iterbarPaths(root).gitignoreFile)).rejects.toMatchObject({ code: "ENOENT" });
    const store = await openFeedbackStore(root);
    expect(await readFile(iterbarPaths(root).gitignoreFile, "utf8")).toBe("*\n");
    await store.close();
  });
});

it.skipIf(process.platform === "win32")("opens an atomic temporary file with owner-only permissions", async () => {
  const actual = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).open;
  const modes: number[] = [];
  vi.mocked(open).mockImplementation(async (path, ...rest) => {
    const handle = await actual(path, ...rest);
    if (String(path).endsWith(".tmp")) modes.push((await handle.stat()).mode & 0o777);
    return handle;
  });
  await writeFileAtomic(root, join(root, "record"), "feedback");
  expect(modes).toEqual([0o600]);
});

/** Makes closing the next temporary file whose name starts with `label-` fail after it has really closed. */
async function failCloseOnce(label: string): Promise<Error> {
  const actual = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).open;
  const injected = Object.assign(new Error("injected close failure"), { code: "EIO" });
  let failed = false;
  vi.mocked(open).mockImplementation(async (path, ...rest) => {
    const handle = await actual(path, ...rest);
    if (!failed && new RegExp(`[/\\\\]${label}-[^/\\\\]+\\.tmp$`).test(String(path))) {
      failed = true;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        throw injected;
      };
    }
    return handle;
  });
  return injected;
}

describe("a temporary file whose close fails", () => {
  it.each(["writeFileAtomic", "createFileAtomic"] as const)("is removed by %s, which rethrows the failure", async (operation) => {
    const tmpDirectory = join(root, "tmp");
    await mkdir(tmpDirectory);
    const target = join(root, "target");
    const injected = await failCloseOnce(operation === "writeFileAtomic" ? "write" : "create");
    const write = operation === "writeFileAtomic" ? writeFileAtomic : createFileAtomic;
    await expect(write(tmpDirectory, target, "data")).rejects.toBe(injected);
    expect(await readdir(tmpDirectory)).toEqual([]);
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("is removed when it is a lock candidate, and acquisition rethrows the failure", async () => {
    await (await openFeedbackStore(root)).close();
    const { lockFile, tmpDirectory } = iterbarPaths(root);
    const injected = await failCloseOnce("lock");
    await expect(acquireStoreLock(lockFile, tmpDirectory)).rejects.toBe(injected);
    expect(await readdir(tmpDirectory)).toEqual([]);
    await expect(stat(lockFile)).rejects.toMatchObject({ code: "ENOENT" });
    await (await acquireStoreLock(lockFile, tmpDirectory)).release();
  });
});

describe("renameDirectory", () => {
  const busy = () => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });

  it("tries a rename Windows refuses while a file inside is held open again, briefly", async () => {
    let calls = 0;
    const waits: number[] = [];
    await renameDirectory(join(root, "from"), join(root, "to"), {
      platform: "win32",
      rename: async () => {
        calls += 1;
        if (calls < 3) throw busy();
      },
      wait: async (ms) => void waits.push(ms),
    });
    expect(calls).toBe(3);
    expect(waits).toEqual([20, 40]);
  });

  it("gives up after about a second, and reports an occupied target on Windows as EEXIST", async () => {
    const options = { platform: "win32" as const, rename: async () => Promise.reject(busy()), wait: async () => undefined };
    await expect(renameDirectory(join(root, "from"), join(root, "to"), options)).rejects.toMatchObject({ code: "EPERM" });
    await mkdir(join(root, "taken"));
    await expect(renameDirectory(join(root, "from"), join(root, "taken"), options)).rejects.toMatchObject({ code: "EEXIST" });
  });

  it("never moves a directory onto a file on Windows, whose rename would replace it", async () => {
    await writeFile(join(root, "taken"), "another file");
    let calls = 0;
    const rename = async () => void (calls += 1);
    await expect(renameDirectory(join(root, "from"), join(root, "taken"), { platform: "win32", rename })).rejects.toMatchObject({ code: "EEXIST" });
    expect(calls).toBe(0);
  });

  it("never moves a directory onto an empty one elsewhere, which POSIX rename would replace", async () => {
    await mkdir(join(root, "from"));
    await mkdir(join(root, "taken"));
    await expect(renameDirectory(join(root, "from"), join(root, "taken"), { platform: "linux" })).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readdir(root)).toEqual(expect.arrayContaining(["from", "taken"]));
  });

  it("does not rename when it cannot tell whether the target is free", async () => {
    let calls = 0;
    const rename = async () => void (calls += 1);
    // A target under a file: lstat fails with ENOTDIR, which proves nothing about whether it is free.
    await writeFile(join(root, "file"), "a file");
    await expect(renameDirectory(join(root, "from"), join(root, "file", "to"), { platform: "linux", rename })).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(calls).toBe(0);
  });

  it("does not retry elsewhere", async () => {
    let calls = 0;
    const rename = async () => {
      calls += 1;
      throw busy();
    };
    await expect(renameDirectory(join(root, "from"), join(root, "to"), { platform: "linux", rename })).rejects.toMatchObject({ code: "EPERM" });
    expect(calls).toBe(1);
  });
});
