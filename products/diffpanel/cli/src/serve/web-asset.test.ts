import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
});
