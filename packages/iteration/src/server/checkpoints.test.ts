import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { chmod, link, lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCheckpoints, type Checkpoints } from "./checkpoints.js";
import { cleanUp, git, temporaryDirectory } from "./test-support.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream), renameSync: vi.fn(actual.renameSync) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, chmod: vi.fn(actual.chmod), link: vi.fn(actual.link), mkdir: vi.fn(actual.mkdir), rename: vi.fn(actual.rename) };
});

// Every step is a Git process or several, which is slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

let repository: string;
let checkpoints: Checkpoints;

const read = (path: string) => readFile(join(repository, path), "utf8");
const write = async (path: string, contents: string) => {
  await mkdir(join(repository, path, ".."), { recursive: true });
  await writeFile(join(repository, path), contents);
};
const exists = (path: string) => stat(join(repository, path)).then(() => true, () => false);

let previousUmask: number;
beforeAll(() => {
  // These fixtures assert modes for paths created with the default permissions.
  previousUmask = process.umask(0o022);
});
afterAll(() => { process.umask(previousUmask); });

beforeEach(async () => {
  repository = await temporaryDirectory("repository");
  git(repository, "init", "--quiet");
  await write(".gitignore", "ignored/\n");
  await write("kept.txt", "kept\n");
  await write("src/changed.txt", "before\n");
  await write("src/removed.txt", "to be removed\n");
  git(repository, "add", "--all");
  git(repository, "commit", "--quiet", "-m", "Start");
  checkpoints = createCheckpoints({ projectRoot: repository, refPrefix: "refs/test/checkpoints/" });
});

afterEach(cleanUp);

const TURN = "turn-000001";
const executable = async (path: string) => ((await stat(join(repository, path))).mode & 0o111) !== 0;
/** What a turn's undo reports when it put back exactly these paths. */
const undid = (...restored: string[]) => ({ restored, skipped: [], ambiguous: [], wholeFolder: false });
/** Leaves a turn's checkpoint as a version from before the end of turns was recorded did: one record, which says nothing about itself. */
function asOlderVersion(turnId: string, prefix = "refs/test/checkpoints/"): void {
  const tree = git(repository, "rev-parse", `${prefix}${turnId}^{tree}`).trim();
  git(repository, "update-ref", `${prefix}${turnId}`, git(repository, "commit-tree", tree, "-m", `Checkpoint before turn ${turnId}`).trim());
  git(repository, "update-ref", "-d", `${prefix}after/${turnId}`);
}
/** Writes what a checkpoint says about itself anew. */
function rewrite(ref: string, change: (meta: Record<string, unknown>) => string): void {
  const [subject = "", , line = ""] = git(repository, "log", "-1", "--format=%B", ref).split("\n");
  const tree = git(repository, "rev-parse", `${ref}^{tree}`).trim();
  git(repository, "update-ref", ref, git(repository, "commit-tree", tree, "-m", `${subject}\n\n${change(JSON.parse(line) as Record<string, unknown>)}`).trim());
}
const BEFORE = "refs/test/checkpoints/turn-000001";
const AFTER = "refs/test/checkpoints/after/turn-000001";
const modeOf = async (path: string) => ((await stat(join(repository, path))).mode & 0o777).toString(8);
const state = () => ({
  status: git(repository, "status", "--porcelain=v2", "--branch"),
  head: git(repository, "rev-parse", "HEAD"),
  staged: git(repository, "diff", "--cached"),
  stash: git(repository, "stash", "list"),
  branches: git(repository, "branch", "--list"),
});

describe("undo of a turn", () => {
  it("keeps the hashes in tree order past two failed reads among more than 64 files", async () => {
    const paths = Array.from({ length: 70 }, (_, index) => `files/${String(index).padStart(2, "0")}.txt`);
    const unreadable = paths[5]!;
    const vanished = paths[65]!;
    await write(".gitattributes", "files/*.txt text eol=crlf\n");
    for (const path of paths) await write(path, "before\r\n");
    git(repository, "add", "--all");
    git(repository, "commit", "--quiet", "-m", "Add files with CRLF");
    const first = (await checkpoints.look(paths[0]!))!.object;
    const oldBlob = git(repository, "rev-parse", `HEAD:${unreadable}`).trim();
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const failed: string[] = [];
    vi.mocked(createReadStream).mockImplementation((path, options) => {
      if (path === join(repository, vanished)) unlinkSync(path);
      const stream = actual.createReadStream(path, options);
      if (path === join(repository, unreadable)) stream.destroy(Object.assign(new Error("Access denied"), { code: "EACCES" }));
      if (path === join(repository, unreadable) || path === join(repository, vanished)) {
        stream.once("error", (error: NodeJS.ErrnoException) => failed.push(error.code!));
      }
      return stream;
    });
    try {
      expect(await checkpoints.take(TURN)).toBe(true);
    } finally {
      vi.mocked(createReadStream).mockImplementation(actual.createReadStream);
    }
    expect(failed.sort()).toEqual(["EACCES", "ENOENT"]);
    expect(await exists(vanished)).toBe(false);
    for (const path of paths) await write(path, "after the edit\r\n");
    const last = (await checkpoints.look(paths[0]!))!.object;
    const reported = paths.map((path) => ({
      path, first: path === unreadable || path === vanished ? `${oldBlob}:${oldBlob}` : first, last, written: true, steady: true,
    }));
    expect(await checkpoints.finish(TURN, [], undefined, reported)).toBe(true);
    const [, , body = ""] = git(repository, "log", "-1", "--format=%B", AFTER).split("\n");
    const meta: unknown = JSON.parse(body);
    expect(meta).toMatchObject({ raw: paths.map((path) => [path, last!.split(":")[1]]) });
    expect(meta).toHaveProperty("ambiguous", [unreadable, vanished]);
  });

  it.each(["last link", "linked folder with a pipe"])("takes and finishes a checkpoint past a %s", async (kind) => {
    const outside = await temporaryDirectory("outside");
    const excluded = join(repository, "excluded");
    const tracked = "excluded/nested/file.txt";
    await write(tracked, "tracked\n");
    git(repository, "add", tracked);
    git(repository, "commit", "--quiet", "-m", "Track an excluded file");
    const target = join(outside, "file.txt");
    if (kind === "last link") {
      await writeFile(target, "outside\n");
      await rm(join(repository, tracked));
      await symlink(target, join(repository, tracked));
    } else {
      execFileSync("mkfifo", [target], { timeout: 2_000 });
      await rm(join(excluded, "nested"), { recursive: true });
      await symlink(outside, join(excluded, "nested"));
    }
    const own = createCheckpoints({ projectRoot: repository, exclude: [excluded] });
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const errors: string[] = [];
    vi.mocked(createReadStream).mockImplementation((path, options) => {
      const stream = actual.createReadStream(path, options);
      if (path === join(repository, tracked)) stream.on("error", (error) => errors.push(error.message));
      return stream;
    });
    try {
      expect(await own.take(TURN)).toBe(true);
      await write("src/changed.txt", "after\n");
      expect(await own.finish(TURN)).toBe(true);
      expect(await own.restore(TURN)).toEqual(undid("src/changed.txt"));
    } finally {
      vi.mocked(createReadStream).mockImplementation(actual.createReadStream);
    }
    expect(await read("src/changed.txt")).toBe("before\n");
    expect(errors).toEqual([expect.stringContaining(kind === "last link" ? "ELOOP" : "Not a regular file")]);
  }, 15_000);

  it("keeps the path readable throughout a replacement", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "after\n");
    await checkpoints.finish(TURN);
    const file = join(repository, "src/changed.txt");
    let missed = false;
    const reader = setInterval(() => { if (!existsSync(file)) missed = true; }, 1);
    try {
      expect(await checkpoints.restore(TURN)).toEqual(undid("src/changed.txt"));
    } finally {
      clearInterval(reader);
    }
    expect(missed).toBe(false);
    expect(await read("src/changed.txt")).toBe("before\n");
    expect((await readdir(join(repository, "src"))).sort()).toEqual(["changed.txt", "removed.txt"]);
  });

  it("keeps an editor rename that lands just after verification", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "after\n");
    await checkpoints.finish(TURN);
    await write("ignored/save", "owner's save\n");
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const file = join(repository, "src/changed.txt");
    // The undo first reads the earlier contents to stage them, then the file it is about to replace.
    vi.mocked(createReadStream).mockImplementationOnce(actual.createReadStream).mockImplementationOnce((path, options) => {
      expect(String(path)).toMatch(/\.held$/);
      const stream = actual.createReadStream(path, options);
      stream.once("end", () => renameSync(join(repository, "ignored/save"), file));
      return stream;
    });
    expect(await checkpoints.restore(TURN)).toEqual({ ...undid(), skipped: ["src/changed.txt"] });
    expect(await read("src/changed.txt")).toBe("owner's save\n");
  });

  it("reports changes from the checkpoint pair only within the project", async () => {
    const inner = createCheckpoints({ projectRoot: join(repository, "src") });
    const changes: boolean[] = [];
    await inner.take(TURN);
    await write("kept.txt", "outside the project");
    git(repository, "add", "kept.txt");
    await inner.finish(TURN, [], (changed) => changes.push(changed));
    await inner.take("turn-000002");
    await write("src/new.txt", "new");
    await inner.finish("turn-000002", [], (changed) => changes.push(changed));
    expect(changes).toEqual([false, true]);
  });

  it("puts back the files the turn changed, made and deleted", async () => {
    // Work the owner had not committed is part of the checkpoint.
    await write("src/uncommitted.txt", "the owner's draft\n");
    await write("src/changed.txt", "the owner's edit\n");
    expect(await checkpoints.take(TURN)).toBe(true);
    // Until the turn's end is recorded there is nothing that says what it changed.
    expect(await checkpoints.scope(TURN)).toBe("incomplete");

    await write("src/changed.txt", "the agent's edit\n");
    await write("src/uncommitted.txt", "overwritten\n");
    await rm(join(repository, "src/removed.txt"));
    await write("src/new/deep/created.txt", "made by the agent\n");
    await write("created.txt", "made by the agent\n");
    expect(await checkpoints.finish(TURN)).toBe(true);
    expect(await checkpoints.scope(TURN)).toBe("turn");

    expect(await checkpoints.restore(TURN)).toEqual(undid(
      "created.txt", "src/changed.txt", "src/new/deep/created.txt", "src/removed.txt", "src/uncommitted.txt",
    ));
    expect(await read("src/changed.txt")).toBe("the owner's edit\n");
    expect(await read("src/uncommitted.txt")).toBe("the owner's draft\n");
    expect(await read("src/removed.txt")).toBe("to be removed\n");
    expect(await read("kept.txt")).toBe("kept\n");
    expect(await exists("created.txt")).toBe(false);
    expect(await exists("src/new")).toBe(false);
  });

  it("leaves alone what was made or changed after the turn, in files the turn did not touch", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "the agent's edit\n");
    await checkpoints.finish(TURN);

    await write("kept.txt", "another thread's edit\n");
    await write("src/later.txt", "made by another thread\n");
    await rm(join(repository, "src/removed.txt"));

    expect(await checkpoints.restore(TURN)).toEqual(undid("src/changed.txt"));
    expect(await read("src/changed.txt")).toBe("before\n");
    expect(await read("kept.txt")).toBe("another thread's edit\n");
    expect(await read("src/later.txt")).toBe("made by another thread\n");
    expect(await exists("src/removed.txt")).toBe(false);
  });

  it("skips a file somebody changed after the turn, and says so", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "the agent's edit\n");
    await write("src/made.txt", "made by the agent\n");
    await write("src/made-then-deleted.txt", "made by the agent\n");
    await rm(join(repository, "src/removed.txt"));
    await write("kept.txt", "the agent's edit\n");
    await checkpoints.finish(TURN);

    await write("src/changed.txt", "the owner's later edit\n");
    await write("src/made.txt", "made by the agent, edited by the owner\n");
    await write("src/removed.txt", "written again by another thread\n");
    // Already as before the turn: nothing to put back and nothing to report.
    await rm(join(repository, "src/made-then-deleted.txt"));

    expect(await checkpoints.restore(TURN)).toEqual({
      restored: ["kept.txt"], skipped: ["src/changed.txt", "src/made.txt", "src/removed.txt"], ambiguous: [], wholeFolder: false,
    });
    expect(await read("kept.txt")).toBe("kept\n");
    expect(await read("src/changed.txt")).toBe("the owner's later edit\n");
    expect(await read("src/made.txt")).toBe("made by the agent, edited by the owner\n");
    expect(await read("src/removed.txt")).toBe("written again by another thread\n");
  });

  it("protects the later of two turns that changed the same file", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "the first turn's edit\n");
    await write("kept.txt", "the first turn's edit\n");
    await checkpoints.take("turn-000002");
    await checkpoints.finish(TURN);
    await write("src/changed.txt", "the second turn's edit\n");
    await checkpoints.finish("turn-000002");

    expect(await checkpoints.restore(TURN)).toEqual({ restored: ["kept.txt"], skipped: ["src/changed.txt"], ambiguous: [], wholeFolder: false });
    expect(await read("src/changed.txt")).toBe("the second turn's edit\n");
    expect(await checkpoints.restore("turn-000002")).toEqual(undid("src/changed.txt"));
    expect(await read("src/changed.txt")).toBe("the first turn's edit\n");
  });

  it("leaves alone what changed while another turn could write too, until the caller says it is the turn's", async () => {
    const OTHER = "turn-000002";
    await checkpoints.take(TURN);
    await write("src/own.txt", "made by the first turn before the second began\n");
    await checkpoints.take(OTHER);
    await write("src/changed.txt", "the second turn's edit\n");
    expect(await checkpoints.finish(OTHER, [{ turnId: TURN, startedFirst: true }])).toBe(true);
    await write("kept.txt", "the first turn's edit after the second ended\n");
    expect(await checkpoints.finish(TURN, [{ turnId: OTHER, startedFirst: false }])).toBe(true);

    // The first turn never touched the file the second one edited, and its undo does not take that edit away.
    expect(await checkpoints.restore(TURN)).toEqual({ restored: ["kept.txt", "src/own.txt"], skipped: [], ambiguous: ["src/changed.txt"], wholeFolder: false });
    expect(await read("src/changed.txt")).toBe("the second turn's edit\n");
    expect(await read("kept.txt")).toBe("kept\n");
    expect(await exists("src/own.txt")).toBe(false);

    // Nothing recorded when the first turn's writes stopped, so all the second turn changed could be either's.
    expect(await checkpoints.restore(OTHER)).toEqual({ restored: [], skipped: [], ambiguous: ["src/changed.txt"], wholeFolder: false });
    expect(await read("src/changed.txt")).toBe("the second turn's edit\n");
    // Only what the caller names is agreed to.
    expect(await checkpoints.restore(OTHER, [], { ambiguous: ["src/seen.txt"] })).toEqual({ restored: [], skipped: [], ambiguous: ["src/changed.txt"], wholeFolder: false });
    expect(await read("src/changed.txt")).toBe("the second turn's edit\n");
    expect(await checkpoints.restore(OTHER, [], { ambiguous: ["src/changed.txt"] })).toEqual(undid("src/changed.txt"));
    expect(await read("src/changed.txt")).toBe("before\n");
    expect(await checkpoints.restore(TURN, [], { ambiguous: true })).toEqual(undid());
  });

  it("counts every change as the turn's when no other turn's record says where both could write", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "an edit while two turns ran\n");
    // The other turn was running before this one and still is: it has no record that narrows anything down.
    await checkpoints.finish(TURN, [{ turnId: "turn-000002", startedFirst: true }]);
    expect(await checkpoints.restore(TURN)).toEqual({ restored: [], skipped: [], ambiguous: ["src/changed.txt"], wholeFolder: false });
    expect(await read("src/changed.txt")).toBe("an edit while two turns ran\n");
  });

  it("keeps a file that was saved after the undo read the folder", async () => {
    const past = new Date(Date.now() - 60_000);
    const age = (path: string) => utimes(join(repository, path), past, past);
    await checkpoints.take(TURN);
    await write("src/changed.txt", "the agent's edit\n");
    await write("src/made.txt", "made by the agent\n");
    await age("src/changed.txt");
    await age("src/made.txt");
    await checkpoints.finish(TURN);
    // Git's index knows both files as the turn left them. A save of the same length at the same time is one it
    // does not notice, which is what any save is that lands after the undo has read the folder.
    git(repository, "config", "core.trustctime", "false");
    git(repository, "add", "src/changed.txt", "src/made.txt");
    await write("src/changed.txt", "the owner's edit\n");
    await write("src/made.txt", "kept by the owner\n");
    await age("src/changed.txt");
    await age("src/made.txt");

    expect(await checkpoints.restore(TURN)).toEqual({ restored: [], skipped: ["src/changed.txt", "src/made.txt"], ambiguous: [], wholeFolder: false });
    expect(await read("src/changed.txt")).toBe("the owner's edit\n");
    expect(await read("src/made.txt")).toBe("kept by the owner\n");
    // Nothing of the undo is left behind in Git's own folder.
    expect((await readdir(join(repository, ".git"))).filter((name) => name.startsWith("devroll-undo-"))).toEqual([]);
  });

  it("does not overwrite an ignored file that was made again where the turn deleted one", async () => {
    await write("notes.txt", "the owner's notes\n");
    await checkpoints.take(TURN);
    await rm(join(repository, "notes.txt"));
    await write(".gitignore", "ignored/\nnotes.txt\n");
    await write("src/changed.txt", "the agent's edit\n");
    await checkpoints.finish(TURN);
    // Ignored now, so no reading of the folder shows it.
    await write("notes.txt", "written again by the owner\n");

    expect(await checkpoints.restore(TURN)).toEqual({ restored: [".gitignore", "src/changed.txt"], skipped: ["notes.txt"], ambiguous: [], wholeFolder: false });
    expect(await read("notes.txt")).toBe("written again by the owner\n");
    expect(await read("src/changed.txt")).toBe("before\n");
  });

  it("counts what somebody outside the daemon changed while the turn ran as the turn's, unless it changed again", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "the agent's edit\n");
    await write("kept.txt", "the owner's edit while the turn ran\n");
    await write("src/removed.txt", "the owner's edit while the turn ran\n");
    await checkpoints.finish(TURN);
    await write("src/removed.txt", "the owner's edit after the turn\n");

    expect(await checkpoints.restore(TURN)).toEqual({ restored: ["kept.txt", "src/changed.txt"], skipped: ["src/removed.txt"], ambiguous: [], wholeFolder: false });
    expect(await read("kept.txt")).toBe("kept\n");
    expect(await read("src/removed.txt")).toBe("the owner's edit after the turn\n");
  });

  it("takes what an undo wrote out of the changes of a turn that was running then", async () => {
    await write("was-folder/inner.txt", "inner\n");
    await checkpoints.take(TURN);
    await write("src/changed.txt", "the first turn's edit\n");
    await write("src/made.txt", "made by the first turn\n");
    await rm(join(repository, "was-folder"), { recursive: true });
    await write("was-folder", "the first turn made a file of it\n");
    await checkpoints.finish(TURN);

    await checkpoints.take("turn-000002");
    await write("kept.txt", "the second turn's edit\n");
    expect((await checkpoints.restore(TURN, ["turn-000002", "turn-000003", "not an id"]))?.restored)
      .toEqual(["src/changed.txt", "src/made.txt", "was-folder", "was-folder/inner.txt"]);
    await checkpoints.finish("turn-000002");

    expect(await checkpoints.restore("turn-000002")).toEqual(undid("kept.txt"));
    expect(await read("src/changed.txt")).toBe("before\n");
    expect(await exists("src/made.txt")).toBe(false);
    expect(await read("was-folder/inner.txt")).toBe("inner\n");
  });

  it("restores a mode the turn changed, a symbolic link, and names with spaces and line breaks", async () => {
    await write("run.sh", "#!/bin/sh\n");
    await chmod(join(repository, "run.sh"), 0o755);
    await write("plain.sh", "#!/bin/sh\n");
    await symlink("kept.txt", join(repository, "link"));
    await write("a name with spaces.txt", "before\n");
    await write("two\nlines.txt", "before\n");
    await write("-dash.txt", "before\n");
    await checkpoints.take(TURN);

    await chmod(join(repository, "run.sh"), 0o644);
    await chmod(join(repository, "plain.sh"), 0o755);
    await rm(join(repository, "link"));
    await symlink("src/changed.txt", join(repository, "link"));
    await symlink("kept.txt", join(repository, "new-link"));
    await write("a name with spaces.txt", "after\n");
    await rm(join(repository, "two\nlines.txt"));
    await write("-dash.txt", "after\n");
    await write("made\there.txt", "made by the agent\n");
    await checkpoints.finish(TURN);

    expect(await checkpoints.restore(TURN)).toEqual(undid(
      "-dash.txt", "a name with spaces.txt", "link", "made\there.txt", "new-link", "plain.sh", "run.sh", "two\nlines.txt",
    ));
    expect(await executable("run.sh")).toBe(true);
    expect(await executable("plain.sh")).toBe(false);
    expect(await readlink(join(repository, "link"))).toBe("kept.txt");
    expect(await lstat(join(repository, "new-link")).catch(() => null)).toBeNull();
    expect(await read("kept.txt")).toBe("kept\n");
    expect(await read("a name with spaces.txt")).toBe("before\n");
    expect(await read("two\nlines.txt")).toBe("before\n");
    expect(await read("-dash.txt")).toBe("before\n");
    expect(await exists("made\there.txt")).toBe(false);
  });

  it("puts a file back where the turn made a folder, and a folder where it made a file", async () => {
    await write("was-file", "file\n");
    await write("was-folder/inner.txt", "inner\n");
    await checkpoints.take(TURN);

    await rm(join(repository, "was-file"));
    await write("was-file/inner.txt", "now a folder\n");
    await rm(join(repository, "was-folder"), { recursive: true });
    await write("was-folder", "now a file\n");
    await checkpoints.finish(TURN);

    expect(await checkpoints.restore(TURN)).toEqual(undid("was-file", "was-file/inner.txt", "was-folder", "was-folder/inner.txt"));
    expect(await read("was-file")).toBe("file\n");
    expect(await read("was-folder/inner.txt")).toBe("inner\n");
  });

  it("does not clear away somebody else's files that stand where a file has to come back", async () => {
    await write("was-file", "file\n");
    await write("was-folder/inner.txt", "inner\n");
    await write("gone/inner.txt", "inner\n");
    await checkpoints.take(TURN);

    await rm(join(repository, "was-file"));
    await write("was-file/inner.txt", "now a folder\n");
    await rm(join(repository, "gone"), { recursive: true });
    await checkpoints.finish(TURN);

    await write("was-file/later.txt", "made by another thread\n");
    await write("was-file/ignored/cache.txt", "not in any checkpoint\n");
    await write("gone", "another thread made a file where the folder was\n");

    expect(await checkpoints.restore(TURN)).toEqual({ restored: ["was-file/inner.txt"], skipped: ["gone/inner.txt", "was-file"], ambiguous: [], wholeFolder: false });
    expect(await read("was-file/later.txt")).toBe("made by another thread\n");
    expect(await read("was-file/ignored/cache.txt")).toBe("not in any checkpoint\n");
    expect(await read("gone")).toBe("another thread made a file where the folder was\n");
    expect(await read("was-folder/inner.txt")).toBe("inner\n");
  });

  it("never touches ignored files", async () => {
    await write("ignored/cache.txt", "before\n");
    await checkpoints.take(TURN);
    await write("ignored/cache.txt", "after\n");
    await write("ignored/new.txt", "new\n");
    await write("src/only/made.txt", "made by the agent\n");
    await write("src/only/ignored/cache.txt", "made by the agent's build\n");
    await checkpoints.finish(TURN);

    expect(await checkpoints.restore(TURN)).toEqual(undid("src/only/made.txt"));
    expect(await read("ignored/cache.txt")).toBe("after\n");
    expect(await exists("ignored/new.txt")).toBe(true);
    // A folder that still holds an ignored file is not empty, and stays.
    expect(await read("src/only/ignored/cache.txt")).toBe("made by the agent's build\n");
  });

  it("never removes a file that was ignored before the turn, also when the turn changed the ignore rules", async () => {
    await write("ignored/private.txt", "the owner's\n");
    await write(".env", "the owner's\n");
    await write(".git/info/exclude", ".env\n");
    await checkpoints.take(TURN);
    await write(".gitignore", "");
    await write(".git/info/exclude", "");
    await write("src/made.txt", "made by the agent\n");
    await checkpoints.finish(TURN);

    expect(await checkpoints.restore(TURN, [], { ambiguous: true })).toEqual({ ...undid(".gitignore", "src/made.txt"), skipped: [".env", "ignored/private.txt"] });
    expect(await read("ignored/private.txt")).toBe("the owner's\n");
    expect(await read(".env")).toBe("the owner's\n");
  });

  it("leaves everything in a repository inside the project alone when the turn removed its .git", async () => {
    await write("nested/a.txt", "the owner's\n");
    git(join(repository, "nested"), "init", "--quiet");
    git(join(repository, "nested"), "add", "--all");
    git(join(repository, "nested"), "commit", "--quiet", "-m", "Start");
    await checkpoints.take(TURN);
    await rm(join(repository, "nested/.git"), { recursive: true });
    await write("src/changed.txt", "after\n");
    await checkpoints.finish(TURN);

    expect(await checkpoints.restore(TURN)).toEqual({ ...undid("src/changed.txt"), skipped: ["nested", "nested/a.txt"] });
    expect(await read("nested/a.txt")).toBe("the owner's\n");
  });

  it("takes no file from outside through a folder that became a link", async () => {
    const outside = await temporaryDirectory("outside");
    await checkpoints.take(TURN);
    await write("early.txt", "made by the agent\n");
    await write("made/file.txt", "same text\n");
    await checkpoints.finish(TURN);
    await writeFile(join(outside, "file.txt"), "same text\n");
    // The folder changes while the undo looks at the file before this one, after it has read the whole project.
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(createReadStream).mockImplementationOnce((...given) => {
      renameSync(join(repository, "made"), join(repository, "moved"));
      symlinkSync(outside, join(repository, "made"));
      return actual.createReadStream(...given);
    });

    expect(await checkpoints.restore(TURN)).toMatchObject({ restored: ["early.txt"], skipped: ["made/file.txt"] });
    expect(await readFile(join(outside, "file.txt"), "utf8")).toBe("same text\n");
  });

  it("does not open a private file to others when it puts it back", async () => {
    await chmod(join(repository, "src/changed.txt"), 0o600);
    await checkpoints.take(TURN);
    await write("src/changed.txt", "after\n");
    await checkpoints.finish(TURN);
    expect(await checkpoints.restore(TURN)).toEqual(undid("src/changed.txt"));
    expect((await stat(join(repository, "src/changed.txt"))).mode & 0o777).toBe(0o600);
  });

  it("shows the earlier contents of a private file to nobody while it puts them back", async () => {
    await chmod(join(repository, "src/changed.txt"), 0o600);
    await checkpoints.take(TURN);
    await write("src/changed.txt", "after\n");
    await checkpoints.finish(TURN);
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const folder = join(repository, "src");
    const modes: string[] = [];
    // Whenever the undo reads a file, what it has put beside the file so far is looked at.
    vi.mocked(createReadStream).mockImplementation((...given) => {
      for (const name of readdirSync(folder)) if (name.endsWith(".tmp")) modes.push((statSync(join(folder, name)).mode & 0o777).toString(8));
      return actual.createReadStream(...given);
    });
    try {
      expect(await checkpoints.restore(TURN)).toEqual(undid("src/changed.txt"));
    } finally {
      vi.mocked(createReadStream).mockImplementation(actual.createReadStream);
    }
    expect(new Set(modes)).toEqual(new Set(["600"]));
  });

  it("gives a private file and folder that the turn deleted back with the permissions they had", async () => {
    await write("secret/key.txt", "private\n");
    await write("secret/open.txt", "in a private folder\n");
    await write("run.sh", "#!/bin/sh\n");
    await chmod(join(repository, "secret/key.txt"), 0o600);
    await chmod(join(repository, "secret"), 0o700);
    await chmod(join(repository, "run.sh"), 0o700);
    await checkpoints.take(TURN);
    for (const path of ["secret", "run.sh", "src/removed.txt"]) await rm(join(repository, path), { recursive: true });
    await checkpoints.finish(TURN);
    expect(await checkpoints.restore(TURN)).toEqual(undid("run.sh", "secret/key.txt", "secret/open.txt", "src/removed.txt"));
    expect(await Promise.all(["secret/key.txt", "secret", "secret/open.txt", "run.sh", "src/removed.txt"].map(modeOf))).toEqual(["600", "700", "644", "700", "644"]);
  });

  it("closes a private folder again that the turn deleted and made anew, to its owner only when its permissions are not known", async () => {
    await write("secret/deep/key.txt", "private\n");
    await write("secret/edited.txt", "private too\n");
    await chmod(join(repository, "secret"), 0o700);
    await chmod(join(repository, "secret/deep"), 0o750);
    const anew = async () => {
      await rm(join(repository, "secret"), { recursive: true });
      await write("secret/edited.txt", "the agent's\n");
      await write("secret/deep/made.txt", "the agent's\n");
      for (const path of ["secret", "secret/deep", "src"]) await chmod(join(repository, path), 0o755);
      await checkpoints.finish(TURN);
    };
    const modes = () => Promise.all(["secret", "secret/deep", "src"].map(modeOf));
    const undone = undid("secret/deep/key.txt", "secret/deep/made.txt", "secret/edited.txt");
    await checkpoints.take(TURN);
    await anew();
    expect(await checkpoints.restore(TURN)).toEqual(undone);
    expect(await modes()).toEqual(["700", "750", "755"]);
    await checkpoints.take(TURN);
    await anew();
    rewrite(BEFORE, ({ modes: noted, ...meta }) => { expect(noted).toContainEqual(["secret", 0o700]); return JSON.stringify(meta); });
    expect(await checkpoints.restore(TURN)).toEqual(undone);
    expect(await modes()).toEqual(["700", "700", "755"]);
  });

  it("leaves a folder as the person shares it when the turn did not make it, whatever is known of its permissions", async () => {
    await chmod(join(repository, "src"), 0o775);
    const turn = async () => {
      await checkpoints.take(TURN);
      await write("src/changed.txt", "after\n");
      await rm(join(repository, "src/removed.txt"));
      await checkpoints.finish(TURN);
    };
    const undone = undid("src/changed.txt", "src/removed.txt");
    await turn();
    rewrite(BEFORE, ({ modes, ...meta }) => { expect(modes).toContainEqual(["src", 0o775]); return JSON.stringify(meta); });
    expect(await checkpoints.restore(TURN)).toEqual(undone);
    expect(await modeOf("src")).toBe("775");
    // Shared only after the turn began, from the usual permissions and from others.
    for (const mode of [0o755, 0o750]) {
      await chmod(join(repository, "src"), mode);
      await turn();
      await chmod(join(repository, "src"), 0o775);
      expect(await checkpoints.restore(TURN)).toEqual(undone);
      expect(await modeOf("src")).toBe("775");
    }
  });

  it("puts the files back also when a folder made anew may not be closed, as one of another account", async () => {
    await write("secret/key.txt", "private\n");
    await chmod(join(repository, "secret"), 0o700);
    await checkpoints.take(TURN);
    await rm(join(repository, "secret"), { recursive: true });
    await write("secret/key.txt", "the agent's\n");
    await chmod(join(repository, "secret"), 0o755);
    await checkpoints.finish(TURN);
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const refused = vi.fn();
    vi.mocked(chmod).mockImplementation(async (path, mode) => {
      if (!String(path).endsWith("/secret")) return actual.chmod(path, mode);
      refused();
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    try {
      expect(await checkpoints.restore(TURN)).toEqual(undid("secret/key.txt"));
    } finally {
      vi.mocked(chmod).mockImplementation(actual.chmod);
    }
    expect(refused).toHaveBeenCalled();
    expect(await read("secret/key.txt")).toBe("private\n");
  });

  it("never lets a private file be read by others while it comes back, also as a copy to another disk", async () => {
    await write("deleted.txt", "x".repeat(4_000_000));
    await write("edited.txt", "y".repeat(4_000_000));
    for (const path of ["deleted.txt", "edited.txt"]) await chmod(join(repository, path), 0o600);
    await checkpoints.take(TURN);
    await rm(join(repository, "deleted.txt"));
    // A tool that writes a new file in place of the old one opens it to others.
    await rm(join(repository, "edited.txt"));
    await write("edited.txt", "the agent's edit\n");
    await checkpoints.finish(TURN);
    expect(await modeOf("edited.txt")).toBe("644");
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementation((from, to) => (String(to).endsWith("deleted.txt") ? Promise.reject(Object.assign(new Error("Another disk"), { code: "EXDEV" })) : actual.link(from, to)));
    const seen = new Set<string>();
    const watch = setInterval(() => {
      for (const name of readdirSync(repository)) {
        const found = /^(deleted|edited)\.txt$|^\.devroll-undo/.test(name) && !name.endsWith(".held") && !name.endsWith(".away") ? statSync(join(repository, name), { throwIfNoEntry: false }) : undefined;
        if (found && found.size !== 17) seen.add((found.mode & 0o777).toString(8));
      }
    }, 0);
    try {
      expect(await checkpoints.restore(TURN)).toEqual(undid("deleted.txt", "edited.txt"));
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    } finally {
      clearInterval(watch);
      vi.mocked(link).mockImplementation(actual.link);
    }
    expect([...seen]).toEqual(["600"]);
    expect(await read("deleted.txt")).toHaveLength(4_000_000);
  });

  it("opens a file to its owner only when the permissions from before the turn are missing or cannot be read", async () => {
    for (const modes of [undefined, "damaged"]) {
      await chmod(join(repository, "src/removed.txt"), 0o600);
      await checkpoints.take(TURN);
      await rm(join(repository, "src/removed.txt"));
      await checkpoints.finish(TURN);
      rewrite(BEFORE, (meta) => JSON.stringify({ ...meta, modes }));
      expect(await checkpoints.restore(TURN)).toEqual(undid("src/removed.txt"));
      expect(await modeOf("src/removed.txt")).toBe("600");
      await checkpoints.drop(TURN);
    }
  });

  it("removes nothing and asks when what a checkpoint says about itself cannot be read", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "after\n");
    await write("made.txt", "made\n");
    await checkpoints.finish(TURN);
    rewrite(BEFORE, (meta) => JSON.stringify({ ...meta, ignored: 7 }));
    rewrite(AFTER, (meta) => JSON.stringify({ ...meta, ambiguous: 7 }));
    expect(await checkpoints.restore(TURN)).toEqual({ ...undid(), skipped: ["made.txt"], ambiguous: ["src/changed.txt"] });
    rewrite(AFTER, () => "not readable");
    expect(await checkpoints.restore(TURN)).toEqual({ ...undid(), skipped: ["made.txt"], ambiguous: ["src/changed.txt"] });
    expect(await checkpoints.restore(TURN, [], { ambiguous: true })).toEqual({ ...undid("src/changed.txt"), skipped: ["made.txt"] });
    expect(await read("made.txt")).toBe("made\n");
  });

  it("leaves a file alone of which only the line endings changed since", async () => {
    await write(".gitattributes", "*.txt text\n");
    await checkpoints.take(TURN);
    await write("src/changed.txt", "one\ntwo\n");
    await write("made.txt", "one\ntwo\n");
    await write("windows.txt", "one\r\ntwo\r\n");
    await checkpoints.finish(TURN);
    await write("src/changed.txt", "one\r\ntwo\r\n");
    await write("made.txt", "one\r\ntwo\r\n");
    expect(await checkpoints.restore(TURN)).toEqual({ ...undid("windows.txt"), skipped: ["made.txt", "src/changed.txt"] });
    expect(await read("src/changed.txt")).toBe("one\r\ntwo\r\n");
    expect(await read("made.txt")).toBe("one\r\ntwo\r\n");
  });

  /** Runs `run` while every read of the file at `path` fails, and expects that one was tried. */
  async function whileUnreadable<T>(path: string, run: () => Promise<T>): Promise<T> {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    let failed = 0;
    vi.mocked(createReadStream).mockImplementation((file, options) => {
      const stream = actual.createReadStream(file, options);
      if (file === join(repository, path)) {
        failed += 1;
        stream.destroy(Object.assign(new Error("Access denied"), { code: "EACCES" }));
      }
      return stream;
    });
    try {
      return await run();
    } finally {
      vi.mocked(createReadStream).mockImplementation(actual.createReadStream);
      expect(failed).toBe(1);
    }
  }

  it("leaves regular files alone after confirmation when the raw ids were dropped", async () => {
    const edited = "src/changed.txt";
    const removed = "src/removed.txt";
    await write(".gitattributes", "*.txt text\n");
    await checkpoints.take(TURN);
    const beforeEdit = (await checkpoints.look(edited))!.object;
    const beforeRemoval = (await checkpoints.look(removed))!.object;
    await write(edited, "agent edit after the checkpoint\r\n");
    await rm(join(repository, removed));
    const afterEdit = (await checkpoints.look(edited))!.object;
    const afterRemoval = (await checkpoints.look(removed))!.object;
    const reported = [
      { path: edited, first: beforeEdit, last: afterEdit, written: true, steady: true },
      { path: removed, first: beforeRemoval, last: afterRemoval, written: true, steady: true },
    ];

    const stringify = JSON.stringify;
    const shortBudget = vi.spyOn(JSON, "stringify").mockImplementation((value, ...args) => {
      const json = Reflect.apply(stringify, JSON, [value, ...args]) as string;
      // Apply a small budget just to the list of raw ids, without allocating a large string.
      return Array.isArray(value) && value[0]?.[0] === edited && json.length > 32
        ? { length: Infinity } as unknown as string : json;
    });
    try {
      expect(await checkpoints.finish(TURN, [], undefined, reported)).toBe(true);
    } finally {
      shortBudget.mockRestore();
    }
    await write(edited, "agent edit after the checkpoint\n");
    expect(await checkpoints.restore(TURN, [], { ambiguous: [edited, removed] })).toEqual({
      ...undid(removed), skipped: [edited],
    });
    expect(await read(edited)).toBe("agent edit after the checkpoint\n");
  });

  it("lists an unreadable end-of-turn file as skipped before offering confirmation", async () => {
    const path = "src/changed.txt";
    await checkpoints.take(TURN);
    const first = (await checkpoints.look(path))!.object;
    await write(path, "after\n");
    const last = (await checkpoints.look(path))!.object;
    const reported = [{ path, first, last, written: true, steady: true }];
    expect(await whileUnreadable(path, () => checkpoints.finish(TURN, [], undefined, reported))).toBe(true);
    expect(await checkpoints.restore(TURN)).toEqual({ ...undid(), skipped: [path] });
    expect(await read(path)).toBe("after\n");
  });

  it("asks about a file that could not be read when the turn began and was saved with other line endings since", async () => {
    await write(".gitattributes", "*.txt text\n");
    await write("src/changed.txt", "one\r\ntwo\r\n");
    expect(await whileUnreadable("src/changed.txt", () => checkpoints.take(TURN))).toBe(true);
    await write("src/changed.txt", "one\ntwo\n");
    const first = (await checkpoints.look("src/changed.txt"))!.object;
    await write("src/changed.txt", "one\ntwo\nthree\n");
    const last = (await checkpoints.look("src/changed.txt"))!.object;
    expect(await checkpoints.finish(TURN, [], undefined, [{ path: "src/changed.txt", first, last, written: true, steady: true }])).toBe(true);
    expect(await checkpoints.restore(TURN)).toEqual({ ...undid(), ambiguous: ["src/changed.txt"] });
    expect(await read("src/changed.txt")).toBe("one\ntwo\nthree\n");
  });

  it("leaves a file alone that could not be read when the turn ended and was saved with other line endings since", async () => {
    await write(".gitattributes", "*.txt text\n");
    await checkpoints.take(TURN);
    await write("src/changed.txt", "one\r\ntwo\r\n");
    expect(await whileUnreadable("src/changed.txt", () => checkpoints.finish(TURN))).toBe(true);
    await write("src/changed.txt", "one\ntwo\n");
    expect(await checkpoints.restore(TURN)).toEqual({ ...undid(), skipped: ["src/changed.txt"] });
    expect(await read("src/changed.txt")).toBe("one\ntwo\n");
  });

  it("leaves a file alone when the record of its line endings is missing", async () => {
    await write(".gitattributes", "*.txt text\n");
    await checkpoints.take(TURN);
    await write("src/changed.txt", "one\r\ntwo\r\n");
    await write("kept.txt", "edited\n");
    await checkpoints.finish(TURN);
    rewrite(AFTER, ({ raw, ...meta }) => { expect(raw).toHaveLength(1); return JSON.stringify(meta); });
    // Now as Git stores it, which looks like what the turn left. So it is asked about, as in a turn from before this record.
    await write("src/changed.txt", "one\ntwo\n");
    expect(await checkpoints.restore(TURN)).toEqual({ ...undid(), ambiguous: ["kept.txt", "src/changed.txt"] });
    expect(await read("src/changed.txt")).toBe("one\ntwo\n");
    expect(await checkpoints.restore(TURN, [], { ambiguous: true })).toEqual(undid("kept.txt", "src/changed.txt"));
  });

  it("undoes only the files that were agreed to when there is no record of the bytes, and asks about one more", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "after\n");
    await write("kept.txt", "after\n");
    await checkpoints.finish(TURN);
    rewrite(AFTER, ({ raw, ...meta }) => { expect(raw).toEqual([]); return JSON.stringify(meta); });
    // The question listed one file; the other changed as well.
    expect(await checkpoints.restore(TURN, [], { ambiguous: ["src/changed.txt"] })).toEqual({ ...undid("src/changed.txt"), ambiguous: ["kept.txt"] });
    expect([await read("src/changed.txt"), await read("kept.txt")]).toEqual(["before\n", "after\n"]);
    expect(await checkpoints.restore(TURN, [], { ambiguous: ["kept.txt"] })).toEqual(undid("kept.txt"));
    expect(await read("kept.txt")).toBe("kept\n");
  });

  it("opens an edited file no further than before the turn, and to its owner only when that is not known", async () => {
    await write("run.sh", "#!/bin/sh\n");
    await chmod(join(repository, "run.sh"), 0o744);
    const edited = async () => {
      await write("run.sh", "after\n");
      await write("kept.txt", "after\n");
      await chmod(join(repository, "kept.txt"), 0o666);
      await checkpoints.finish(TURN);
    };
    await checkpoints.take(TURN);
    await edited();
    expect(await checkpoints.restore(TURN)).toEqual(undid("kept.txt", "run.sh"));
    expect([await modeOf("kept.txt"), await modeOf("run.sh")]).toEqual(["644", "744"]);
    await checkpoints.take(TURN);
    await edited();
    rewrite(BEFORE, ({ modes, ...meta }) => { expect(modes).toEqual([["run.sh", 0o744]]); return JSON.stringify(meta); });
    expect(await checkpoints.restore(TURN)).toEqual(undid("kept.txt", "run.sh"));
    expect([await modeOf("kept.txt"), await modeOf("run.sh")]).toEqual(["600", "700"]);
  });

  it("keeps the turn's file when the earlier one cannot be placed and Git's data is on another disk", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "after\n");
    await checkpoints.finish(TURN);
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const otherDisk = () => Promise.reject(Object.assign(new Error("Another disk"), { code: "EXDEV" }));
    vi.mocked(rename).mockImplementation((from, to) => (String(to).includes(".git") ? otherDisk() : actual.rename(from, to)));
    // No second name beside the file, and a folder on the way that cannot be made.
    vi.mocked(link).mockImplementation((from, to) => (String(to).endsWith(".held") ? otherDisk() : actual.link(from, to)));
    vi.mocked(mkdir).mockImplementationOnce(otherDisk);
    try {
      expect(await checkpoints.restore(TURN)).toEqual({ ...undid(), skipped: ["src/changed.txt"] });
    } finally {
      vi.mocked(rename).mockImplementation(actual.rename);
      vi.mocked(link).mockImplementation(actual.link);
    }
    expect(await read("src/changed.txt")).toBe("after\n");
    expect((await readdir(join(repository, "src"))).sort()).toEqual(["changed.txt", "removed.txt"]);
  });

  it("keeps what is saved in the instant between the last check of a file and its replacement", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "after\n");
    await checkpoints.finish(TURN);
    const file = join(repository, "src/changed.txt");
    const sync = await vi.importActual<typeof import("node:fs")>("node:fs");
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    // As long and as old as the file the undo checked: only its contents tell.
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    let saved = false;
    const save = (paths: unknown[]) => { if (!saved && paths.includes(file)) { saved = true; writeFileSync(file, "saved\n"); utimesSync(file, 1_700_000_000, 1_700_000_000); } };
    vi.mocked(renameSync).mockImplementation((from, to) => { save([from, to]); sync.renameSync(from, to); });
    vi.mocked(rename).mockImplementation((from, to) => { save([from, to]); return actual.rename(from, to); });
    try {
      expect(await checkpoints.restore(TURN)).toEqual({ ...undid(), skipped: ["src/changed.txt"] });
    } finally {
      vi.mocked(renameSync).mockImplementation(sync.renameSync);
      vi.mocked(rename).mockImplementation(actual.rename);
    }
    expect(await read("src/changed.txt")).toBe("saved\n");
    expect((await readdir(join(repository, "src"))).sort()).toEqual(["changed.txt", "removed.txt"]);
  });

  it("does not put a late save back over one that came after it", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "after\n");
    await checkpoints.finish(TURN);
    const file = join(repository, "src/changed.txt");
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(renameSync).mockImplementationOnce((from, to) => { writeFileSync(from, "late\n"); actual.renameSync(from, to); });
    vi.mocked(createReadStream).mockImplementation((path, options) => {
      // The earlier file stands there by now, and an editor writes into it.
      if (String(path).endsWith(".away")) writeFileSync(file, "the newest save\n");
      return actual.createReadStream(path, options);
    });
    const undone = await checkpoints.restore(TURN).finally(() => { vi.mocked(createReadStream).mockImplementation(actual.createReadStream); });
    expect(undone).toEqual({ ...undid(), skipped: ["src/changed.txt"] });
    expect(await read("src/changed.txt")).toBe("the newest save\n");
  });

  it("does not put a file it took back over a newer save", async () => {
    const past = new Date(Date.now() - 60_000);
    await checkpoints.take(TURN);
    await write("made.txt", "made by the agent\n");
    await utimes(join(repository, "made.txt"), past, past);
    await checkpoints.finish(TURN);
    git(repository, "config", "core.trustctime", "false");
    git(repository, "add", "made.txt");
    // A save Git does not notice, so the undo takes the file and has to give it back.
    await write("made.txt", "kept by the owner\n");
    await utimes(join(repository, "made.txt"), past, past);
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(mkdir).mockImplementationOnce(async (...given) => {
      writeFileSync(join(repository, "made.txt"), "the newest save\n");
      return actual.mkdir(...given);
    });
    expect(await checkpoints.restore(TURN)).toEqual({ ...undid(), skipped: ["made.txt"] });
    expect(await read("made.txt")).toBe("the newest save\n");
  });

  it("does not wait at a named pipe for something to read", async () => {
    execFileSync("mkfifo", [join(repository, "pipe")]);
    expect(await checkpoints.look("pipe")).toBeNull();
  }, 5_000);

  it("does not wait at a file that became a pipe while an undo looked at it", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "after\n");
    await checkpoints.finish(TURN);
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(createReadStream).mockImplementation((path, options) => {
      if (String(path).endsWith(".held")) execFileSync("sh", ["-c", 'rm "$0" && mkfifo "$0"', String(path)]);
      return actual.createReadStream(path, options);
    });
    const undone = await checkpoints.restore(TURN).finally(() => { vi.mocked(createReadStream).mockImplementation(actual.createReadStream); });
    expect(undone).toEqual({ ...undid(), skipped: ["src/changed.txt"] });
    expect(await read("src/changed.txt")).toBe("after\n");
  }, 10_000);

  it("leaves the excluded folder alone, also when Git ignores it", async () => {
    for (const folder of [".data", "ignored"]) {
      const own = createCheckpoints({ projectRoot: repository, refPrefix: `refs/test/own-${folder.replace(".", "")}/`, exclude: [join(repository, folder)] });
      await write(`${folder}/thread.json`, "before the turn\n");
      expect(await own.take(TURN)).toBe(true);
      await write(`${folder}/thread.json`, "during the turn\n");
      await write(`${folder}/new.json`, "new\n");
      await write("src/changed.txt", `the agent's edit, ${folder}\n`);
      expect(await own.finish(TURN)).toBe(true);
      expect(git(repository, "ls-tree", "-r", "--name-only", `refs/test/own-${folder.replace(".", "")}/after/${TURN}`)).not.toContain(folder);
      await write(`${folder}/thread.json`, "after the turn\n");

      expect(await own.restore(TURN)).toEqual(undid("src/changed.txt"));
      expect(await read(`${folder}/thread.json`)).toBe("after the turn\n");
      expect(await exists(`${folder}/new.json`)).toBe(true);
    }
  });

  it("changes nothing when the turn changed nothing, whatever happened since", async () => {
    await checkpoints.take(TURN);
    await checkpoints.finish(TURN);
    await write("src/changed.txt", "the owner's later edit\n");
    expect(await checkpoints.restore(TURN)).toEqual(undid());
    expect(await read("src/changed.txt")).toBe("the owner's later edit\n");
  });

  it("never touches the owner's index, branch, stash or work in progress", async () => {
    await write("src/changed.txt", "staged by the owner\n");
    git(repository, "add", "src/changed.txt");
    await write("src/changed.txt", "edited again, not staged\n");
    const before = state();

    await checkpoints.take(TURN);
    expect(git(repository, "show", `refs/test/checkpoints/${TURN}:src/changed.txt`)).toBe("edited again, not staged\n");
    expect(state()).toEqual(before);

    await write("src/changed.txt", "the agent's edit\n");
    const during = state();
    await checkpoints.finish(TURN);
    expect(git(repository, "for-each-ref", "--format=%(refname)", "refs/test/")).toBe(`refs/test/checkpoints/after/${TURN}\nrefs/test/checkpoints/${TURN}\n`);
    expect(git(repository, "show", `refs/test/checkpoints/after/${TURN}:src/changed.txt`)).toBe("the agent's edit\n");
    expect(state()).toEqual(during);

    await checkpoints.restore(TURN);
    expect(await read("src/changed.txt")).toBe("edited again, not staged\n");
    expect(state()).toEqual(before);
  });

  it("records and restores only the project folder, not the rest of the work tree", async () => {
    const inner = createCheckpoints({ projectRoot: join(repository, "src"), refPrefix: "refs/test/checkpoints/" });
    await inner.take(TURN);
    await write("kept.txt", "the owner's work outside the project folder\n");
    await write("src/changed.txt", "the agent's edit\n");
    await write("src/only.txt", "made by the agent\n");
    await rm(join(repository, "src/removed.txt"));
    await inner.finish(TURN);
    expect(await inner.restore(TURN)).toEqual(undid("src/changed.txt", "src/only.txt", "src/removed.txt"));
    expect(await read("src/changed.txt")).toBe("before\n");
    expect(await read("kept.txt")).toBe("the owner's work outside the project folder\n");
  });

  it("keeps to a project folder whose name begins with two dots, and to one reached through a link", async () => {
    await write("..prototype/own.txt", "before\n");
    const dotted = createCheckpoints({ projectRoot: join(repository, "..prototype"), refPrefix: "refs/test/dotted/" });
    await dotted.take(TURN);
    await write("kept.txt", "the owner's work outside the project folder\n");
    await write("..prototype/own.txt", "the agent's edit\n");
    await dotted.finish(TURN);
    // The owner's edit outside the folder is in neither record, so it is no change of the turn's.
    expect(git(repository, "show", `refs/test/dotted/after/${TURN}:kept.txt`)).toBe("kept\n");
    expect(await dotted.restore(TURN)).toEqual(undid("..prototype/own.txt"));
    expect(await read("kept.txt")).toBe("the owner's work outside the project folder\n");

    const link = join(await temporaryDirectory("link"), "project");
    await symlink(join(repository, "src"), link);
    const linked = createCheckpoints({ projectRoot: link, refPrefix: "refs/test/linked/" });
    await linked.take(TURN);
    await write("kept.txt", "more of the owner's work\n");
    await write("src/changed.txt", "the agent's edit\n");
    await linked.finish(TURN);
    expect(await linked.restore(TURN)).toEqual(undid("src/changed.txt"));
    expect(await read("kept.txt")).toBe("more of the owner's work\n");
  });

  it("does not remove the project folder itself when the turn's files were all that was in it", async () => {
    await mkdir(join(repository, "project"));
    const inner = createCheckpoints({ projectRoot: join(repository, "project"), refPrefix: "refs/test/checkpoints/" });
    await inner.take(TURN);
    await write("project/deep/made.txt", "made by the agent\n");
    await inner.finish(TURN);
    expect(await inner.restore(TURN)).toEqual(undid("project/deep/made.txt"));
    expect(await exists("project/deep")).toBe(false);
    expect(await exists("project")).toBe(true);
  });

  it("has no end to record for a turn without a checkpoint", async () => {
    expect(await checkpoints.finish(TURN)).toBe(false);
    expect(await checkpoints.scope(TURN)).toBeNull();
    expect(git(repository, "for-each-ref", "refs/test/")).toBe("");
  });
});

describe("checkpoints", () => {
  it("puts the whole folder back from a checkpoint that has no record of the turn's end", async () => {
    await write("run.sh", "#!/bin/sh\n");
    await chmod(join(repository, "run.sh"), 0o755);
    await write("ignored/cache.txt", "before\n");
    expect(await checkpoints.take(TURN)).toBe(true);
    asOlderVersion(TURN);
    expect(await checkpoints.scope(TURN)).toBe("folder");

    await write("src/changed.txt", "the agent's edit\n");
    await rm(join(repository, "run.sh"));
    await write("src/new/deep/created.txt", "made by the agent\n");
    await write("ignored/cache.txt", "after\n");
    // With nothing to tell the turn's changes from later ones, later ones go back too.
    await write("kept.txt", "the owner's later edit\n");

    // Which is why it is never done unasked.
    await expect(checkpoints.restore(TURN)).rejects.toThrow(/whole project folder/);
    await expect(checkpoints.restore(TURN, [], { ambiguous: true })).rejects.toThrow(/whole project folder/);
    expect(await read("kept.txt")).toBe("the owner's later edit\n");
    expect(await exists("src/new/deep/created.txt")).toBe(true);

    // Nothing says whether a file that seems new was there and ignored, so none is deleted.
    expect(await checkpoints.restore(TURN, [], { wholeFolder: true })).toEqual({
      restored: ["kept.txt", "run.sh", "src/changed.txt"], skipped: ["src/new/deep/created.txt"], ambiguous: [], wholeFolder: true,
    });
    expect(await read("src/changed.txt")).toBe("before\n");
    expect(await read("kept.txt")).toBe("kept\n");
    expect(await executable("run.sh")).toBe(true);
    expect(await exists("src/new/deep/created.txt")).toBe(true);
    expect(await read("ignored/cache.txt")).toBe("after\n");
    expect(await checkpoints.restore(TURN, [], { wholeFolder: true })).toEqual({ restored: [], skipped: ["src/new/deep/created.txt"], ambiguous: [], wholeFolder: true });
  });

  it("restores nothing from a checkpoint that lost its record of the turn's end", async () => {
    await checkpoints.take(TURN);
    await write("src/changed.txt", "the agent's edit\n");
    await checkpoints.finish(TURN);
    // As a deletion leaves it that stopped half-way, or somebody's clean-up of refs.
    git(repository, "update-ref", "-d", `refs/test/checkpoints/after/${TURN}`);
    await write("kept.txt", "the owner's later edit\n");
    await write("src/later.txt", "made by the owner since\n");

    expect(await checkpoints.scope(TURN)).toBe("incomplete");
    expect(await checkpoints.restore(TURN)).toBeNull();
    expect(await checkpoints.restore(TURN, [], { wholeFolder: true })).toBeNull();
    expect(await read("kept.txt")).toBe("the owner's later edit\n");
    expect(await read("src/later.txt")).toBe("made by the owner since\n");
    expect(await read("src/changed.txt")).toBe("the agent's edit\n");
  });

  it("deletes a checkpoint from its start, so that what a failed deletion leaves is never a start without an end", async () => {
    await checkpoints.take(TURN);
    await checkpoints.finish(TURN);
    // The record of the start cannot be deleted: a folder stands where the lock file of its ref has to be made.
    await mkdir(join(repository, ".git", "refs", "test", "checkpoints", `${TURN}.lock`));
    await checkpoints.drop(TURN);
    expect(await checkpoints.scope(TURN)).toBe("turn");
    expect(git(repository, "for-each-ref", "--format=%(refname)", "refs/test/")).toBe(`refs/test/checkpoints/after/${TURN}\nrefs/test/checkpoints/${TURN}\n`);
  });

  it("counts only its own project folder's checkpoints when it makes room for a new one", async () => {
    await write("other/file.txt", "before\n");
    const expired: string[] = [];
    const own = createCheckpoints({ projectRoot: join(repository, "src"), refPrefix: "refs/test/shared/", keep: 2, onExpired: (turnIds) => expired.push(...turnIds) });
    const other = createCheckpoints({ projectRoot: join(repository, "other"), refPrefix: "refs/test/shared/", keep: 2 });
    await own.take(TURN);
    await write("src/changed.txt", "the agent's edit\n");
    await own.finish(TURN);
    for (let turn = 2; turn <= 5; turn += 1) {
      expect(await other.take(`turn-00000${turn}`)).toBe(true);
      expect(await other.finish(`turn-00000${turn}`)).toBe(true);
    }
    // Four newer turns of another project folder in the same repository pushed nothing of this one's out.
    expect(await own.list()).toEqual([TURN]);
    expect(await other.list()).toHaveLength(2);
    expect(expired).toEqual([]);
    expect(await own.restore(TURN)).toEqual(undid("src/changed.txt"));

    // Its own third turn does, and the caller is told which turn can no longer be undone.
    await own.take("turn-000006");
    await own.take("turn-000007");
    expect(expired).toHaveLength(1);
    expect(await own.list()).toHaveLength(2);
    expect(await own.scope(expired[0] ?? "")).toBeNull();
    expect(await other.list()).toHaveLength(2);
  });

  it("works in a repository without a commit", async () => {
    const fresh = await temporaryDirectory("fresh");
    git(fresh, "init", "--quiet");
    await writeFile(join(fresh, "one.txt"), "one\n");
    const own = createCheckpoints({ projectRoot: fresh });
    expect(await own.take(TURN)).toBe(true);
    await writeFile(join(fresh, "one.txt"), "two\n");
    expect(await own.finish(TURN)).toBe(true);
    expect(await own.restore(TURN)).toEqual(undid("one.txt"));
    expect(await readFile(join(fresh, "one.txt"), "utf8")).toBe("one\n");
    expect(git(fresh, "for-each-ref", "--format=%(refname)")).toBe(`refs/devroll/checkpoints/after/${TURN}\nrefs/devroll/checkpoints/${TURN}\n`);
  });

  it("keeps the checkpoints of the newest turns, both records of each", async () => {
    const few = createCheckpoints({ projectRoot: repository, refPrefix: "refs/test/few/", keep: 3 });
    for (let turn = 1; turn <= 5; turn += 1) {
      expect(await few.take(`turn-00000${turn}`)).toBe(true);
      expect(await few.finish(`turn-00000${turn}`)).toBe(true);
    }
    const kept = await few.list();
    expect(kept).toHaveLength(3);
    expect(kept).toContain("turn-000005");
    const refs = git(repository, "for-each-ref", "--format=%(refname)", "refs/test/few/").trim().split("\n");
    expect(refs.sort()).toEqual([...kept.map((id) => `refs/test/few/${id}`), ...kept.map((id) => `refs/test/few/after/${id}`)].sort());
  });

  it("records no end for a turn whose checkpoint was pushed out by newer turns", async () => {
    const few = createCheckpoints({ projectRoot: repository, refPrefix: "refs/test/few/", keep: 1 });
    await few.take(TURN);
    await few.take("turn-000002");
    expect(await few.finish(TURN)).toBe(false);
    expect(await few.restore(TURN)).toBeNull();
    expect(git(repository, "for-each-ref", "--format=%(refname)", "refs/test/few/")).toBe("refs/test/few/turn-000002\n");
  });

  it("drops a checkpoint, after which there is nothing to restore", async () => {
    await checkpoints.take(TURN);
    await checkpoints.finish(TURN);
    await checkpoints.drop(TURN);
    await checkpoints.drop(TURN);
    expect(await checkpoints.list()).toEqual([]);
    expect(git(repository, "for-each-ref", "refs/test/")).toBe("");
    expect(await checkpoints.restore(TURN)).toBeNull();
    expect(await checkpoints.restore("turn-000002")).toBeNull();
  });

  it("takes no checkpoint outside a Git work tree", async () => {
    const plain = createCheckpoints({ projectRoot: await temporaryDirectory("plain") });
    expect(await plain.take(TURN)).toBe(false);
    expect(await plain.finish(TURN)).toBe(false);
    expect(await plain.scope(TURN)).toBeNull();
    expect(await plain.restore(TURN)).toBeNull();
    expect(await plain.list()).toEqual([]);
  });

  it("refuses a ref prefix or a turn id that could name another ref", async () => {
    expect(() => createCheckpoints({ projectRoot: repository, refPrefix: "refs/heads" })).toThrow(/prefix/);
    expect(() => createCheckpoints({ projectRoot: repository, refPrefix: "heads/x/" })).toThrow(/prefix/);
    expect(() => createCheckpoints({ projectRoot: repository, refPrefix: "refs/a/../b/" })).toThrow(/prefix/);
    await expect(checkpoints.take("../heads/main")).rejects.toThrow(/turn id/);
    await expect(checkpoints.finish("after/turn-000001")).rejects.toThrow(/turn id/);
    await expect(checkpoints.restore("--force")).rejects.toThrow(/turn id/);
    await expect(checkpoints.drop("../heads/main")).rejects.toThrow(/turn id/);
  });
});
