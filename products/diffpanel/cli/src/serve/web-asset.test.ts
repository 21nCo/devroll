import * as files from "node:fs/promises";
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asset } from "./web.js";

// Runs between the path check and the open, where another process could change the file.
const hooks = vi.hoisted((): { beforeOpen(path: string): Promise<void> } => ({ beforeOpen: async () => {} }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = async (...args: Parameters<typeof actual.open>) => {
    await hooks.beforeOpen(String(args[0]));
    return actual.open(...args);
  };
  return { ...actual, open };
});

describe.skipIf(process.platform === "win32")("reading a library file", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-web-asset-test-"));
    await mkdir(join(home, "assets"));
    await writeFile(join(home, "assets", "image.png"), "inside");
    await writeFile(join(home, "outside.png"), "private");
    hooks.beforeOpen = async () => {};
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("reads a file in the scope", async () => {
    expect((await asset(home, "assets", "image.png"))?.toString()).toBe("inside");
  });

  it("finds nothing where a folder or a socket stands in place of the file", async () => {
    await mkdir(join(home, "assets", "folder"));
    // A socket's path is short on purpose: the system refuses a long one.
    const short = await mkdtemp("/tmp/dp-");
    const server = createServer();
    try {
      await mkdir(join(short, "assets"));
      await new Promise<void>((resolve) => server.listen(join(short, "assets", "s"), resolve));
      expect(await asset(home, "assets", "folder")).toBeNull();
      expect(await asset(short, "assets", "s")).toBeNull();
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(short, { recursive: true, force: true });
    }
  });

  it("does not follow a link put in the file's place after the path was checked", async () => {
    let swapped = false;
    hooks.beforeOpen = async (path) => {
      await rm(path);
      await symlink(join(home, "outside.png"), path);
      swapped = true;
    };
    expect(await asset(home, "assets", "image.png")).toBeNull();
    expect(swapped).toBe(true);
  });

  it("reads nothing from another file moved to the same path after the path was checked", async () => {
    let swapped = false;
    hooks.beforeOpen = async (path) => {
      await rename(join(home, "outside.png"), path);
      swapped = true;
    };
    const { open } = files;
    const handles: files.FileHandle[] = [];
    const reads: string[] = [];
    const spy = vi.spyOn(files, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      handles.push(handle);
      vi.spyOn(handle, "read").mockImplementation(async () => { reads.push("read"); throw new Error("read"); });
      vi.spyOn(handle, "readFile").mockImplementation(async () => { reads.push("readFile"); throw new Error("readFile"); });
      return handle;
    });
    try {
      expect(await asset(home, "assets", "image.png")).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(reads).toEqual([]);
    expect(handles.map(({ fd }) => fd)).toEqual([-1]);
  });

  it("reads nothing from another place when a folder on the way becomes a link after the path was checked", async () => {
    const folder = join(home, "assets", "folder");
    const outside = join(home, "outside");
    await mkdir(folder);
    await mkdir(outside);
    await writeFile(join(folder, "image.png"), "inside");
    await writeFile(join(outside, "image.png"), "private");
    let swapped = false;
    hooks.beforeOpen = async () => {
      await rename(folder, `${folder}-aside`);
      await symlink(outside, folder);
      swapped = true;
    };
    const { open } = files;
    const handles: files.FileHandle[] = [];
    const reads: string[] = [];
    const spy = vi.spyOn(files, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      handles.push(handle);
      for (const method of ["read", "readFile"] as const) {
        const original = handle[method].bind(handle) as (...values: unknown[]) => unknown;
        Object.assign(handle, { [method]: (...values: unknown[]) => { reads.push(method); return original(...values); } });
      }
      return handle;
    });
    try {
      expect(await asset(home, "assets", "folder/image.png")).toBeNull();
      expect(await asset(home, "assets", "folder/missing.png")).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(reads).toEqual([]);
    // macOS refuses the open itself. Linux opens the file, finds it elsewhere and closes it.
    expect(handles.map(({ fd }) => fd)).toEqual(process.platform === "linux" ? [-1] : []);
  });

  it("finds nothing when a folder on the way becomes a link to a folder that holds the same file", async () => {
    const folder = join(home, "assets", "folder");
    const outside = join(home, "outside");
    await mkdir(folder);
    await mkdir(outside);
    await writeFile(join(folder, "image.png"), "inside");
    // One file under two names, so only the place of the open file tells them apart.
    await link(join(folder, "image.png"), join(outside, "image.png"));
    let swapped = false;
    hooks.beforeOpen = async () => {
      await rename(folder, `${folder}-aside`);
      await symlink(outside, folder);
      swapped = true;
    };
    expect(await asset(home, "assets", "folder/image.png")).toBeNull();
    expect(swapped).toBe(true);
  });
});

it("reads a picture in a folder of the library on every system", async () => {
  const home = await mkdtemp(join(tmpdir(), "diffpanel-web-asset-test-"));
  try {
    hooks.beforeOpen = async () => {};
    await mkdir(join(home, "assets", "folder"), { recursive: true });
    await writeFile(join(home, "assets", "folder", "image.png"), "inside");
    expect((await asset(home, "assets", "folder/image.png"))?.toString()).toBe("inside");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
