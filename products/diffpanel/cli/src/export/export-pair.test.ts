import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ExportFileSystem, writeExport } from "./export.js";

// The page and its JSON source always come from one export. Synthetic texts only: the repository is public.

// Stands in for a drive without hard links: a lock in a folder of this name fails the way it does on exFAT.
vi.mock("@devfn/ports", async (original) => {
  const ports = await original<typeof import("@devfn/ports")>();
  return {
    ...ports,
    withFileLock: ((lock, ...rest) => lock.includes("no-hard-links")
      ? Promise.reject(Object.assign(new Error("operation not supported"), { code: "ENOTSUP" }))
      : ports.withFileLock(lock, ...rest)) as typeof ports.withFileLock,
  };
});

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "diffpanel-export-pair-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

/** The folder's entries in a fixed order; `readdir` promises none. */
const names = async (folder = directory) => (await readdir(folder)).sort();

const built = (text: string, name = "a") => ({ html: text, json: text, files: { html: `${name}.html`, json: `${name}.json` } });
const pair = async (name = "a") => [await readFile(join(directory, `${name}.html`), "utf8"), await readFile(join(directory, `${name}.json`), "utf8")];

/** Runs `before` ahead of the rename that puts the JSON file in place, the second step of an export. */
function beforeSecondStep(before: () => Promise<void>): ExportFileSystem {
  return {
    writeFile,
    rename: (async (from, to) => {
      if (String(to).endsWith(".json")) await before();
      await rename(from, to);
    }) as typeof rename,
  };
}

/** Starts an export and stops it between its two steps, until `resume` is called. */
async function pausedExport(text: string, folder = directory) {
  let resume!: () => void;
  const resumed = new Promise<void>((done) => { resume = done; });
  let written!: Promise<unknown>;
  await new Promise<void>((reached, failed) => {
    written = writeExport(built(text), folder, beforeSecondStep(() => {
      reached();
      return resumed;
    }));
    written.catch(failed);
  });
  return { resume, written };
}

describe("two exports at the same time", () => {
  it("makes the second export of the same names wait, and leaves a matching pair", async () => {
    const first = await pausedExport("first");
    let steps = 0;
    const second = writeExport(built("second"), directory, {
      writeFile,
      rename: ((from, to) => {
        steps += 1;
        return rename(from, to);
      }) as typeof rename,
    });
    try {
      await Promise.race([second, delay(500)]);
      expect(steps).toBe(0);
    } finally {
      first.resume();
      await Promise.all([first.written, second]);
    }
    expect(steps).toBe(2);
    expect(await pair()).toEqual(["second", "second"]);
    // The lock is gone too.
    expect(await names()).toEqual(["a.html", "a.json"]);
  });

  it("does not make an export with other names wait", async () => {
    const first = await pausedExport("first");
    try {
      await writeExport(built("other", "b"), directory);
      expect(await pair("b")).toEqual(["other", "other"]);
      // The first one is still between its steps.
      expect(await readdir(directory)).not.toContain("a.json");
    } finally {
      first.resume();
      await first.written;
    }
    expect(await pair()).toEqual(["first", "first"]);
    expect(await names()).toEqual(["a.html", "a.json", "b.html", "b.json"]);
  });

  it("exports past the lock of an ended process, and repairs the pair it left", async () => {
    await writeExport(built("old"), directory);
    const script = `
      import { rename, writeFile } from "node:fs/promises";
      import { writeExport } from ${JSON.stringify(new URL("export.ts", import.meta.url).href)};
      await writeExport(${JSON.stringify(built("ended"))}, process.argv[1], {
        writeFile,
        rename: async (from, to) => {
          if (to.endsWith(".json")) process.exit(7);
          await rename(from, to);
        },
      });
    `;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script, directory], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8", timeout: 30_000,
    });
    expect(child.status, child.stderr).toBe(7);
    expect(await pair()).toEqual(["ended", "old"]);
    const locks = async () => (await readdir(directory)).filter((name) => name.includes(".lock"));
    expect(await locks()).toHaveLength(1);

    await writeExport(built("new"), directory);
    expect(await pair()).toEqual(["new", "new"]);
    expect(await locks()).toEqual([]);
  }, 45_000);

  it("removes the lock also when the file names are as long as they can be", async () => {
    // The temporary name adds 18 characters to a file name of at most 255.
    const name = "n".repeat(255 - 18 - ".html".length);
    await writeExport(built("long", name), directory);
    expect(await names()).toEqual([`${name}.html`, `${name}.json`]);
  });

  it("frees the target when the lock cannot be released at once", async () => {
    const lockFolder = async () => join(directory, (await readdir(directory)).find((name) => name.endsWith(".lock"))!);
    let blocker = "";
    await writeExport(built("first"), directory, beforeSecondStep(async () => {
      // The lock is released by renaming it to this name, which a folder with something in it prevents.
      const lock = await lockFolder();
      const { token } = JSON.parse(await readFile(join(lock, "owner.json"), "utf8")) as { token: string };
      blocker = `${lock}.released.${token}`;
      await mkdir(join(blocker, "in-the-way"), { recursive: true });
    }));
    await rm(blocker, { recursive: true });
    expect(await names()).toEqual(["a.html", "a.json"]);
    await writeExport(built("second"), directory);
    expect(await pair()).toEqual(["second", "second"]);
  });

  it("keeps exports apart on a drive without hard links too", async () => {
    for (const variable of ["HOME", "USERPROFILE", "APPDATA"]) vi.stubEnv(variable, join(directory, "home"));
    const folder = join(directory, "no-hard-links");
    const first = await pausedExport("first", folder);
    let done = false;
    const second = writeExport(built("second"), folder).then(() => { done = true; });
    try {
      await Promise.race([second, delay(500)]);
      expect(done).toBe(false);
      expect(await readFile(join(folder, "a.html"), "utf8")).toBe("first");
    } finally {
      first.resume();
      await Promise.all([first.written, second]);
    }
    expect(await readFile(join(folder, "a.html"), "utf8")).toBe("second");
    expect(await readFile(join(folder, "a.json"), "utf8")).toBe("second");
    expect(await names(folder)).toEqual(["a.html", "a.json"]);
    const left = await readdir(join(directory, "home"), { recursive: true });
    expect(left.filter((name) => name.includes(".lock"))).toEqual([]);
  });
});

describe("a second file that cannot be put in place", () => {
  const diskFull = beforeSecondStep(async () => {
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });

  it("puts the earlier page back beside the earlier source", async () => {
    await writeExport(built("old"), directory);
    await expect(writeExport(built("new"), directory, diskFull)).rejects.toThrow("disk full");
    expect(await pair()).toEqual(["old", "old"]);
    expect(await names()).toEqual(["a.html", "a.json"]);
  });

  it("leaves an empty folder empty", async () => {
    await expect(writeExport(built("new"), directory, diskFull)).rejects.toThrow("disk full");
    expect(await names()).toEqual([]);
  });

  it("reports the first error and keeps a copy of the earlier page when it cannot be put back", async () => {
    await writeExport(built("old"), directory);
    let steps = 0;
    const failing = {
      writeFile,
      rename: (async (from, to) => {
        steps += 1;
        if (steps > 1) throw new Error(steps === 2 ? "disk full" : "folder gone");
        await rename(from, to);
      }) as typeof rename,
    };
    await expect(writeExport(built("new"), directory, failing)).rejects.toThrow("disk full");
    expect(steps).toBe(3);
    const [copy, ...rest] = await names();
    expect(rest).toEqual(["a.html", "a.json"]);
    expect(await readFile(join(directory, copy!), "utf8")).toBe("old");
  });
});
