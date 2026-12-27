import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ExportFileSystem, writeExport } from "./export.js";

// The page and its JSON source always come from one export. Synthetic texts only: the repository is public.

const drive = vi.hoisted(() => ({
  hardLinks: true,
  releases: true,
  /** Runs once, right before the lock of an export is moved away. */
  beforeRelease: undefined as (() => Promise<void>) | undefined,
  /** The next lock is taken, and reported as a failure. */
  hidesNextLock: false,
  /** The end of a path that cannot be read. */
  unreadable: undefined as string | undefined,
  /** Whether `path` ends with `end`, which is written with "/", also on Windows. */
  endsWith: (path: unknown, end: string) => String(path).replaceAll("\\", "/").endsWith(end),
  /** Runs once, right after a page with the text `page` was read, at its path or beside it. */
  afterReading: undefined as { page: string; run: () => Promise<void> } | undefined,
  /** Temporary files of a page or a JSON file cannot be removed. */
  removes: true,
  /** Nothing can be put back at the path of a page. Without hard links a part of it is written there first. */
  putsBack: true,
  /** The next temporary names get these random parts. */
  randomParts: [] as string[],
  /** The next look at a temporary page finds no folder, as when the drive is gone for a moment. */
  goneForNextLook: false,
  /** Every look at a file finds another file number, as a FAT drive can give after a rename. */
  changesFileNumbers: false,
  fileNumber: 0n,
}));

afterEach(() => {
  drive.hardLinks = true;
  drive.releases = true;
  drive.beforeRelease = undefined;
  drive.hidesNextLock = false;
  drive.unreadable = undefined;
  drive.afterReading = undefined;
  drive.removes = true;
  drive.putsBack = true;
  drive.randomParts = [];
  drive.goneForNextLook = false;
  drive.changesFileNumbers = false;
});

vi.mock("node:crypto", async (original) => {
  const crypto = await original<typeof import("node:crypto")>();
  return {
    ...crypto,
    randomBytes: ((size: number) => size === 6 && drive.randomParts.length > 0
      ? Buffer.from(drive.randomParts.shift()!, "hex")
      : crypto.randomBytes(size)) as typeof crypto.randomBytes,
  };
});

const noHardLinks = () => Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });

// Stands in for a drive without hard links, and for one that lets nobody move a lock away. The lock library does not go
// through this mock.
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const lookAt = (path: unknown) => {
    if (!drive.goneForNextLook || !/\.a\.html\.[0-9a-f]+\.tmp$/.test(String(path))) return;
    drive.goneForNextLook = false;
    throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
  };
  return {
    ...fs,
    access: (async (path, mode) => {
      lookAt(path);
      await fs.access(path, mode);
    }) as typeof fs.access,
    stat: (async (path: string, options: object) => {
      lookAt(path);
      const found = await fs.stat(path, options);
      if (drive.changesFileNumbers) Object.assign(found, { ino: drive.fileNumber += 1n });
      return found;
    }) as typeof fs.stat,
    link: (async (from, to) => {
      if (!drive.hardLinks) throw noHardLinks();
      if (!drive.putsBack && drive.endsWith(to, "/a.html")) throw Object.assign(new Error("no answer from the drive"), { code: "EIO" });
      await fs.link(from, to);
    }) as typeof fs.link,
    writeFile: (async (path: string, data: string, options: object) => {
      if (drive.putsBack || !drive.endsWith(path, "/a.html")) return fs.writeFile(path, data, options);
      await fs.writeFile(path, "o", options);
      throw Object.assign(new Error("no space for the rest"), { code: "ENOSPC" });
    }) as typeof fs.writeFile,
    readFile: (async (path: string, ...rest: []) => {
      if (drive.unreadable && drive.endsWith(path, drive.unreadable)) throw Object.assign(new Error("no answer from the drive"), { code: "EIO" });
      const content = await fs.readFile(path, ...rest);
      const after = drive.afterReading;
      if (after && /a\.html(\.[0-9a-f]+\.tmp)?$/.test(String(path)) && String(content) === after.page) {
        drive.afterReading = undefined;
        await after.run();
      }
      return content;
    }) as typeof fs.readFile,
    rm: (async (path, options) => {
      if (!drive.removes && /\.a\.(html|json)\.[0-9a-f]+\.tmp$/.test(String(path))) throw Object.assign(new Error("cannot remove"), { code: "EBUSY" });
      await fs.rm(path, options);
    }) as typeof fs.rm,
    rename: (async (from, to) => {
      if (!drive.releases && String(to).includes(".released.")) throw Object.assign(new Error("drive is busy"), { code: "EBUSY" });
      if (String(to).includes(".claim.released.")) {
        const before = drive.beforeRelease;
        drive.beforeRelease = undefined;
        await before?.();
      }
      await fs.rename(from, to);
      if (drive.hidesNextLock && String(to).endsWith(".claim")) {
        drive.hidesNextLock = false;
        throw Object.assign(new Error("no answer from the drive"), { code: "EIO" });
      }
    }) as typeof fs.rename,
  };
});

// Without hard links the lock of the library fails everywhere, also in a home folder.
vi.mock("@devroll/dev/ports", async (original) => {
  const ports = await original<typeof import("@devroll/dev/ports")>();
  return {
    ...ports,
    withFileLock: ((lock, ...rest) => drive.hardLinks
      ? ports.withFileLock(lock, ...rest)
      : Promise.reject(noHardLinks())) as typeof ports.withFileLock,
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

/** The lock folder of the export that is paused in `directory`, and what it records. */
async function currentLock() {
  const folder = join(directory, (await readdir(directory)).find((name) => name.endsWith(".claim"))!);
  const [record] = await readdir(folder);
  return { folder, record: record!, owner: JSON.parse(await readFile(join(folder, record!), "utf8")) as Record<string, unknown> };
}

const endedPid = () => spawnSync(process.execPath, ["--eval", ""]).pid;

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

  it("frees the target after a drive that was busy for long recovers, while the process runs on", async () => {
    // The lock for this drive is released by the mocked rename.
    drive.hardLinks = false;
    drive.releases = false;
    await expect(writeExport(built("second"), directory)).rejects.toThrow("drive is busy");
    // The files are in place; only the lock is still there.
    expect(await pair()).toEqual(["second", "second"]);
    expect(await names()).toHaveLength(3);
    drive.releases = true;
    await writeExport(built("third"), directory);
    expect(await pair()).toEqual(["third", "third"]);
    expect(await names()).toEqual(["a.html", "a.json"]);
  }, 20_000);

  it.each([
    { hardLinks: true, meanwhile: "nothing" },
    { hardLinks: false, meanwhile: "nothing" },
    { hardLinks: true, meanwhile: "an empty folder" },
    { hardLinks: false, meanwhile: "an empty folder" },
  ])("frees the target after its drive was gone, with $meanwhile in its place (hard links: $hardLinks)", async ({ hardLinks, meanwhile }) => {
    drive.hardLinks = hardLinks;
    const folder = join(directory, "exports");
    const away = join(directory, "unplugged");
    await expect(writeExport(built("first"), folder, {
      writeFile,
      rename: (async (from, to) => {
        await rename(from, to);
        if (!String(to).endsWith(".json")) return;
        // Both files are in place; the lock goes away with the drive before it is released.
        await rename(folder, away);
        if (meanwhile === "an empty folder") await mkdir(folder);
      }) as typeof rename,
    })).rejects.toThrow();
    await rm(folder, { recursive: true, force: true });
    await rename(away, folder);
    await writeExport(built("second"), folder);
    expect(await readFile(join(folder, "a.html"), "utf8")).toBe("second");
    expect(await readFile(join(folder, "a.json"), "utf8")).toBe("second");
    expect((await names(folder)).filter((name) => /\.(lock|claim)/.test(name))).toEqual([]);
  }, 20_000);

  it("leaves the lock of another export alone when the drive goes away during the release", async () => {
    const folder = join(directory, "exports");
    const away = join(directory, "unplugged");
    let other!: Awaited<ReturnType<typeof pausedExport>>;
    const locks = async () => (await names(folder)).filter((name) => name.endsWith(".claim"));
    drive.beforeRelease = async () => {
      await rename(folder, away);
      other = await pausedExport("other", folder);
    };
    await expect(writeExport(built("first"), folder)).rejects.toThrow();
    try {
      expect(await locks()).toHaveLength(1);
      expect(await readdir(join(folder, (await locks())[0]!))).toHaveLength(1);
    } finally {
      other.resume();
      await other.written;
    }
    expect(await names(folder)).toEqual(["a.html", "a.json"]);
    // The first drive comes back with the lock of the first export, which this process still frees.
    await rm(folder, { recursive: true });
    await rename(away, folder);
    await writeExport(built("second"), folder);
    expect(await readFile(join(folder, "a.html"), "utf8")).toBe("second");
    expect(await readFile(join(folder, "a.json"), "utf8")).toBe("second");
    expect(await locks()).toEqual([]);
  }, 20_000);

  it("uses and frees a lock that the drive gave it while reporting a failure", async () => {
    drive.hidesNextLock = true;
    await writeExport(built("first"), directory);
    expect(drive.hidesNextLock).toBe(false);
    expect(await pair()).toEqual(["first", "first"]);
    expect(await names()).toEqual(["a.html", "a.json"]);
  }, 20_000);

  it.each(["a container or another computer", undefined])("does not take over a lock when its process cannot be looked up here (%s)", async (processes) => {
    const first = await pausedExport("first");
    const { folder, record, owner } = await currentLock();
    first.resume();
    await first.written;
    // Its process ID is free on this computer, which says nothing about a process elsewhere.
    await mkdir(folder);
    await writeFile(join(folder, record), JSON.stringify({ ...owner, pid: endedPid(), processes }));
    let done = false;
    const second = writeExport(built("second"), directory).then(() => { done = true; });
    try {
      await Promise.race([second, delay(3_000)]);
      expect(done).toBe(false);
      expect(await pair()).toEqual(["first", "first"]);
    } finally {
      await rm(folder, { recursive: true, force: true });
      await second;
    }
    expect(await pair()).toEqual(["second", "second"]);
  }, 20_000);

  it.runIf(process.platform === "darwin")("records the computer in its lock, and not the kernel build that other computers have too", async () => {
    const first = await pausedExport("first");
    const { owner } = await currentLock();
    first.resume();
    await first.written;
    expect(owner.processes).toMatch(/^darwin [0-9A-F-]{36}$/);
    const build = spawnSync("/usr/sbin/sysctl", ["-n", "kern.uuid"], { encoding: "utf8" }).stdout.trim();
    expect(build).not.toBe("");
    expect(owner.processes).not.toContain(build);
  });

  it.each([true, false])("makes the second export wait when only one of the two can make hard links (the first: %s)", async (firstCan) => {
    drive.hardLinks = firstCan;
    const first = await pausedExport("first");
    drive.hardLinks = !firstCan;
    let done = false;
    const second = writeExport(built("second"), directory).then(() => { done = true; });
    try {
      await Promise.race([second, delay(500)]);
      expect(done).toBe(false);
      expect(await readFile(join(directory, "a.html"), "utf8")).toBe("first");
    } finally {
      first.resume();
      await Promise.all([first.written, second]);
    }
    expect(await pair()).toEqual(["second", "second"]);
    expect(await names()).toEqual(["a.html", "a.json"]);
  });
});

describe("a drive without hard links", () => {
  beforeEach(() => { drive.hardLinks = false; });

  it("makes the second export wait, also when its home folder is another one", async () => {
    const homes = (name: string) => {
      for (const variable of ["HOME", "USERPROFILE", "APPDATA"]) vi.stubEnv(variable, join(directory, name));
    };
    const folder = join(directory, "exports");
    homes("one");
    const first = await pausedExport("first", folder);
    homes("two");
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
    // Nothing was written outside the target.
    expect(await names()).toEqual(["exports"]);
  });

  it("lets only one of many exports past the lock of an ended process, and leaves nothing of it", async () => {
    const paused = await pausedExport("paused");
    const { folder: lock, record, owner } = await currentLock();
    paused.resume();
    await paused.written;
    const pid = endedPid();
    for (const [folder, letter] of [[lock, "a"], [`${lock}.waiting.${"b".repeat(24)}`, "b"]] as const) {
      const token = letter.repeat(24);
      await mkdir(folder);
      await writeFile(join(folder, record.replace(String(owner.token), token)), JSON.stringify({ ...owner, token, pid }));
    }
    let inside = 0;
    let most = 0;
    const counted: ExportFileSystem = {
      writeFile,
      rename: (async (from, to) => {
        const last = String(to).endsWith(".json");
        if (!last) most = Math.max(most, inside += 1);
        await delay(5);
        await rename(from, to);
        if (last) inside -= 1;
      }) as typeof rename,
    };
    await Promise.all(Array.from({ length: 12 }, (_, index) => writeExport(built(`export ${index}`), directory, counted)));
    expect(most).toBe(1);
    const [html, json] = await pair();
    expect(html).toBe(json);
    expect(await names()).toEqual(["a.html", "a.json"]);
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

  it.each([
    { step: "first", earlier: true }, { step: "first", earlier: false },
    { step: "second", earlier: true }, { step: "second", earlier: false },
  ])("keeps the new pair when the $step step was done but reported as failed (over an earlier export: $earlier)", async ({ step, earlier }) => {
    if (earlier) await writeExport(built("old"), directory);
    await writeExport(built("new"), directory, {
      writeFile,
      rename: (async (from, to) => {
        await rename(from, to);
        if (String(to).endsWith(step === "first" ? ".html" : ".json")) throw Object.assign(new Error("no answer from the drive"), { code: "EIO" });
      }) as typeof rename,
    });
    expect(await pair()).toEqual(["new", "new"]);
    expect(await names()).toEqual(["a.html", "a.json"]);
  });

  /** Does the rename of the file that ends with `suffix`, reports it as failed, and leaves that file unreadable. */
  const unknownStep = (suffix: string): ExportFileSystem => ({
    writeFile,
    rename: (async (from, to) => {
      await rename(from, to);
      if (!drive.endsWith(to, suffix)) return;
      drive.unreadable = suffix;
      throw Object.assign(new Error("no answer from the drive"), { code: "EIO" });
    }) as typeof rename,
  });

  it.each([
    { suffix: "/a.html", left: ["new", "old"] },
    { suffix: "/a.json", left: ["new", "new"] },
  ])("changes nothing more and names the copy of the earlier page when $suffix cannot be read after a failure", async ({ suffix, left }) => {
    await writeExport(built("old"), directory);
    const error = await writeExport(built("new"), directory, unknownStep(suffix)).catch((failure: unknown) => failure as Error);
    drive.unreadable = undefined;
    const [copy, ...rest] = await names();
    expect(rest).toEqual(["a.html", "a.json"]);
    expect(await readFile(join(directory, copy!), "utf8")).toBe("old");
    expect((error as Error).message).toContain("no answer from the drive");
    expect((error as Error).message).toContain(join(directory, copy!));
    expect(await pair()).toEqual(left);
  });

  it("keeps the new page when the JSON file cannot be read after a failure and there was no earlier page", async () => {
    await expect(writeExport(built("new"), directory, unknownStep("/a.json"))).rejects.toThrow("no answer from the drive");
    drive.unreadable = undefined;
    expect(await pair()).toEqual(["new", "new"]);
    expect(await names()).toEqual(["a.html", "a.json"]);
  });

  it.each([true, false])("leaves the pair of another export alone when the folder was replaced between the steps (over an earlier export: %s)", async (earlier) => {
    const folder = join(directory, "exports");
    if (earlier) await writeExport(built("old"), folder);
    const failed = writeExport(built("first"), folder, beforeSecondStep(async () => {
      await rename(folder, join(directory, "unplugged"));
      await writeExport(built("other"), folder);
    }));
    await expect(failed).rejects.toThrow("ENOENT");
    expect(await readFile(join(folder, "a.html"), "utf8")).toBe("other");
    expect(await readFile(join(folder, "a.json"), "utf8")).toBe("other");
    expect(await names(folder)).toEqual(["a.html", "a.json"]);
  }, 20_000);

  it.each([true, false])("neither replaces nor removes a page that another export has written since (over an earlier export: %s)", async (earlier) => {
    if (earlier) await writeExport(built("old"), directory);
    const error = await writeExport(built("new"), directory, beforeSecondStep(async () => {
      await writeFile(join(directory, "a.html"), "other");
      throw new Error("disk full");
    })).catch((failure: unknown) => failure as Error);
    expect((error as Error).message).toContain("disk full");
    expect(await readFile(join(directory, "a.html"), "utf8")).toBe("other");
    const copies = (await names()).filter((name) => name.endsWith(".tmp"));
    expect(copies).toHaveLength(earlier ? 1 : 0);
    for (const copy of copies) {
      expect(await readFile(join(directory, copy), "utf8")).toBe("old");
      expect((error as Error).message).toContain(join(directory, copy));
    }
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

  it("finds the file that cannot be read also behind a Windows path separator", async () => {
    drive.unreadable = "/a.html";
    await expect(readFile("exports\\a.html")).rejects.toThrow("no answer from the drive");
    await expect(readFile("exports/a.html")).rejects.toThrow("no answer from the drive");
  });

  /** The temporary files in the folder, with their text. */
  const copies = async () => Promise.all((await names()).filter((name) => name.endsWith(".tmp"))
    .map(async (name) => ({ path: join(directory, name), text: await readFile(join(directory, name), "utf8") })));
  const page = () => readFile(join(directory, "a.html"), "utf8");
  const failedExport = async (fs = diskFull) => {
    const error = await writeExport(built("new"), directory, fs).catch((failure: unknown) => failure);
    return (error as Error).message;
  };
  /** Another export writes its page over the one that was just written, and the JSON file cannot be put in place. */
  const otherPage = beforeSecondStep(async () => {
    await writeFile(join(directory, "a.html"), "other");
    throw new Error("disk full");
  });

  describe.each([true, false])("undoing it (hard links: %s)", (hardLinks) => {
    beforeEach(() => { drive.hardLinks = hardLinks; });

    it("puts the earlier page back, and leaves nothing else", async () => {
      await writeExport(built("old"), directory);
      expect(await failedExport()).toBe("disk full");
      expect(await pair()).toEqual(["old", "old"]);
      expect(await names()).toEqual(["a.html", "a.json"]);
    });

    it("leaves the place empty when there was no earlier page", async () => {
      expect(await failedExport()).toBe("disk full");
      expect(await names()).toEqual([]);
    });

    it("does not put the earlier page back over a newer one, and names the copy", async () => {
      await writeExport(built("old"), directory);
      drive.afterReading = { page: "new", run: () => writeFile(join(directory, "a.html"), "newer") };
      const message = await failedExport();
      expect(await page()).toBe("newer");
      const kept = await copies();
      expect(kept.map(({ text }) => text)).toEqual(["old"]);
      expect(message).toBe(`disk full. The earlier page is kept as ${kept[0]!.path}.`);
    });

    it("does not remove a newer page when there was no earlier one", async () => {
      drive.afterReading = { page: "new", run: () => writeFile(join(directory, "a.html"), "newer") };
      expect(await failedExport()).toBe("disk full");
      expect(await page()).toBe("newer");
      expect(await names()).toEqual(["a.html"]);
    });

    it("keeps and names the copy of the earlier page when it cannot be put back after the page was moved aside", async () => {
      await writeExport(built("old"), directory);
      drive.putsBack = false;
      const message = await failedExport();
      expect(await names()).toEqual([expect.stringMatching(/^\.a\.html\..*\.tmp$/), ...(hardLinks ? [] : ["a.html"]), "a.json"]);
      const [kept] = await copies();
      expect(kept!.text).toBe("old");
      expect(message).toBe(`disk full. The earlier page is kept as ${kept!.path}.`);
      // The next export repairs it.
      drive.putsBack = true;
      await writeExport(built("next"), directory);
      expect(await pair()).toEqual(["next", "next"]);
    });

    it("puts a page that is not its own back where it was", async () => {
      expect(await failedExport(otherPage)).toBe("disk full");
      expect(await page()).toBe("other");
      expect(await names()).toEqual(["a.html"]);
    });

    it("keeps a page that is not its own beside a newer one, and names every copy", async () => {
      await writeExport(built("old"), directory);
      drive.afterReading = { page: "other", run: () => writeFile(join(directory, "a.html"), "newer") };
      const message = await failedExport(otherPage);
      expect(await page()).toBe("newer");
      const kept = await copies();
      expect(kept.map(({ text }) => text).sort()).toEqual(["old", "other"]);
      expect(message).toContain("disk full");
      for (const { path } of kept) expect(message).toContain(path);
    });
  });

  it.each([true, false])("puts the earlier page back when moving the page aside was done but reported as failed (over an earlier export: %s)", async (earlier) => {
    if (earlier) await writeExport(built("old"), directory);
    expect(await failedExport({
      writeFile,
      rename: (async (from, to) => {
        if (String(to).endsWith(".json")) throw new Error("disk full");
        await rename(from, to);
        if (String(from).endsWith("a.html")) throw Object.assign(new Error("no answer from the drive"), { code: "EIO" });
      }) as typeof rename,
    })).toBe("disk full");
    expect(await names()).toEqual(earlier ? ["a.html", "a.json"] : []);
    if (earlier) expect(await pair()).toEqual(["old", "old"]);
  });

  it("puts a page back when it cannot be told whose it is", async () => {
    await writeExport(built("old"), directory);
    let aside = "";
    const message = await failedExport({
      writeFile,
      rename: (async (from, to) => {
        if (String(to).endsWith(".json")) throw new Error("disk full");
        await rename(from, to);
        if (String(from).endsWith("a.html")) drive.unreadable = aside = String(to).replaceAll("\\", "/");
      }) as typeof rename,
    });
    drive.unreadable = undefined;
    expect(aside).not.toBe("");
    // As it was before the undo, with a copy of the earlier page.
    expect(await pair()).toEqual(["new", "old"]);
    const kept = await copies();
    expect(kept.map(({ text }) => text)).toEqual(["old"]);
    for (const { path } of kept) expect(message).toContain(path);
  });

  it.each([true, false])("does not remove the page of another export that it moved aside while the drive was gone for a moment (over an earlier export: %s)", async (earlier) => {
    if (earlier) await writeExport(built("old"), directory);
    const message = await failedExport({
      writeFile,
      rename: (async (from, to) => {
        if (String(to).endsWith(".json")) {
          await writeFile(join(directory, "a.html"), "other");
          throw new Error("disk full");
        }
        await rename(from, to);
        if (!String(from).endsWith("a.html")) return;
        drive.goneForNextLook = true;
        throw Object.assign(new Error("no answer from the drive"), { code: "EIO" });
      }) as typeof rename,
    });
    expect(drive.goneForNextLook).toBe(false);
    expect(message).toContain("disk full");
    // At its path, or under the name that the error gives.
    const found = [{ path: join(directory, "a.html"), text: await page().catch(() => "") }, ...(await copies()).filter(({ path }) => message.includes(path))];
    expect(found.map(({ text }) => text)).toContain("other");
  });

  it.each([true, false])("undoes the page on a drive that gives a file another number after a rename (over an earlier export: %s)", async (earlier) => {
    if (earlier) await writeExport(built("old"), directory);
    drive.changesFileNumbers = true;
    expect(await failedExport()).toBe("disk full");
    expect(await names()).toEqual(earlier ? ["a.html", "a.json"] : []);
    if (earlier) expect(await pair()).toEqual(["old", "old"]);
  });

  it.runIf(process.platform !== "win32")("keeps both files private when the folder is replaced before they are written", async () => {
    const folder = join(directory, "exports");
    let replaced = false;
    await writeExport(built("new"), folder, {
      writeFile: (async (...args: Parameters<typeof writeFile>) => {
        if (!replaced) {
          replaced = true;
          await rename(folder, join(directory, "unplugged"));
          await mkdir(folder);
        }
        await writeFile(...args);
      }) as typeof writeFile,
      rename,
    });
    for (const name of ["a.html", "a.json"]) expect((await stat(join(folder, name))).mode & 0o777).toBe(0o600);
  });

  it.each([
    { file: "page", others: [] },
    { file: "JSON file", others: ["000000000001"] },
    { file: "copy of the earlier page", others: ["000000000001", "000000000002"] },
    { file: "page that is moved aside", others: ["000000000001", "000000000002", "000000000003"] },
  ])("never removes or replaces a kept copy whose name its $file gets", async ({ file, others }) => {
    // The copy that an earlier failed export kept, under the name that the next one gets.
    const taken = "00000000000f";
    const copy = join(directory, `.a.${file === "JSON file" ? "json" : "html"}.${taken}.tmp`);
    await writeExport(built("old"), directory);
    await writeFile(copy, "kept");
    drive.randomParts = [...others, taken];
    expect(await failedExport()).toMatch(/EEXIST|disk full/);
    expect(await readFile(copy, "utf8")).toBe("kept");
    expect(await pair()).toEqual(["old", "old"]);
    // Nothing of the failed export stays.
    expect(await names()).toEqual([expect.stringContaining(taken), "a.html", "a.json"]);
  });

  it.each([1, 2])("leaves no file behind when writing temporary file %s breaks off halfway", async (broken) => {
    let writes = 0;
    expect(await failedExport({
      writeFile: (async (path: string, data: string, options: object) => {
        writes += 1;
        if (writes !== broken) return writeFile(path, data, options);
        await writeFile(path, data.slice(0, 1), options);
        throw Object.assign(new Error("no space for the rest"), { code: "ENOSPC" });
      }) as typeof writeFile,
      rename,
    })).toBe("no space for the rest");
    expect(await names()).toEqual([]);
  });

  it("reports the first error when the temporary files cannot be removed", async () => {
    await writeExport(built("old"), directory);
    drive.removes = false;
    expect(await failedExport()).toBe("disk full");
    expect(await pair()).toEqual(["old", "old"]);
  });

  it("names the copy of the earlier page also when the temporary files cannot be removed", async () => {
    await writeExport(built("old"), directory);
    drive.removes = false;
    const message = await failedExport(otherPage);
    expect(message).toContain("disk full. The earlier page is kept as ");
    expect((await copies()).filter(({ path, text }) => text === "old" && message.includes(path))).toHaveLength(1);
  });

  it("reports temporary files that cannot be removed after a complete export", async () => {
    drive.removes = false;
    await expect(writeExport(built("new"), directory)).rejects.toThrow("cannot remove");
    expect(await pair()).toEqual(["new", "new"]);
  });
});
