import { EventEmitter } from "node:events";
import { access, appendFile, mkdir, mkdtemp, open, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join, parse, relative } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(), spawn,
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, realpath: vi.fn(fs.realpath), stat: vi.fn(fs.stat), access: vi.fn(fs.access), open: vi.fn(fs.open) };
});

vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  return { ...os, userInfo: vi.fn(os.userInfo) };
});

let root: string;
let start: string;
let checkout: string;
let bin: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "diffpanel-lookup-")));
  start = join(root, "start");
  checkout = join(root, "checkout");
  bin = join(root, "checkout-tools");
  for (const project of [start, checkout]) {
    await mkdir(join(project, "subfolder"), { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: test\n");
  }
  vi.stubEnv("DIFFPANEL_LAUNCHER_CWD", join(start, "subfolder"));
  vi.resetModules();
  spawn.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function program(directory: string, name = "git", mode = 0o755) {
  await mkdir(directory, { recursive: true });
  const file = join(directory, name);
  await writeFile(file, "", { mode });
  return file;
}

describe.skipIf(process.platform === "win32")("absolute PATH selection", () => {
  it("selects the first executable outside both project folders", async () => {
    const { hostProgram } = await import("./program-lookup.js");
    const file = await program(bin);
    const entries = [
      "", ".", "relative", dirname(await program(join(start, "bin"))),
      dirname(await program(join(checkout, "bin"))),
      dirname(await program(join(root, "tools", "node_modules", ".bin"))),
      dirname(await program(join(root, "readable"), "git", 0o644)), bin,
      dirname(await program(join(root, "alternate"))),
    ];
    const env = { PATH: entries.join(delimiter) };
    expect(await hostProgram("git", env, join(checkout, "subfolder"))).toEqual({ file, env });
  });

  it("uses resolved paths for directory and file eligibility", async () => {
    const { hostProgram } = await import("./program-lookup.js");
    const earlier = await program(join(checkout, "bin"));
    const global = await program(join(root, "prefix", "lib", "node_modules", "tool"));
    const file = await program(bin);
    const linkedDirectory = join(root, "linked-directory");
    const linkedProgram = join(root, "linked-program");
    const globalBin = join(root, "prefix", "bin");
    await symlink(dirname(earlier), linkedDirectory, "dir");
    await mkdir(linkedProgram);
    await mkdir(globalBin);
    await symlink(earlier, join(linkedProgram, "git"));
    await symlink(global, join(globalBin, "git"));
    const env = { PATH: [linkedDirectory, linkedProgram, globalBin, bin].join(delimiter) };
    expect((await hostProgram("git", env, checkout)).file).toBe(file);
    const aliasBin = join(root, "aliases");
    await mkdir(aliasBin);
    const alias = join(aliasBin, "git");
    await symlink(await program(bin, "git-launcher"), alias);
    expect((await hostProgram("git", { PATH: aliasBin }, checkout)).file).toBe(alias);
  });

  it.each([".", "package bin"])("starts capture and object reads with an absolute Git path (%s)", async (entry) => {
    const { captureReview } = await import("./capture.js");
    const file = await program(bin);
    const packageBin = dirname(await program(join(start, "node_modules", ".bin")));
    vi.stubEnv("PATH", [entry === "." ? "." : packageBin, bin].join(delimiter));
    const sha = "a".repeat(40);
    const output = [checkout, sha, "100644 blob object\texample.txt\0", "8", "example\n"];
    spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      process.nextTick(() => {
        child.stdout.end(output.shift());
        child.emit("close", 0);
      });
      return child;
    });
    const review = await captureReview({ type: "repository", repository: join(checkout, "subfolder") });
    expect(review.files[0]?.afterContent?.toString()).toBe("example\n");
    expect(spawn.mock.calls.map(([executable, args]) => [executable, args[0]])).toEqual(
      ["rev-parse", "rev-parse", "ls-tree", "cat-file", "show"].map((command) => [file, command]),
    );
  });

  describe("started outside a checkout", () => {
    let home: string;

    beforeEach(async () => {
      home = join(root, "people", "home");
      await mkdir(join(home, "plain"), { recursive: true });
      vi.mocked(userInfo).mockReturnValue({ homedir: home } as ReturnType<typeof userInfo>);
    });
    afterEach(() => { vi.mocked(userInfo).mockReset(); });

    async function startIn(folder: string) {
      vi.spyOn(process, "cwd").mockReturnValue(folder);
      vi.stubEnv("DIFFPANEL_LAUNCHER_CWD", folder);
      return (await import("./program-lookup.js")).hostProgram;
    }

    it.each([
      ["the home folder", () => home],
      ["the folder that contains the home folder", () => dirname(home)],
      ["the root of the drive", () => parse(home).root],
    ])("skips Git below home when started in %s", async (_name, folder) => {
      const hostProgram = await startIn(folder());
      const file = await program(join(home, "tools"));
      const skipped = [
        "tools", dirname(await program(join(home, "node_modules", ".bin"))), dirname(await program(join(checkout, "bin"))),
      ];
      const env = { PATH: [...skipped, dirname(file)].join(delimiter) };
      await expect(hostProgram("git", env, checkout)).rejects.toMatchObject({ code: "ENOENT" });
      // The opener has no operation folder.
      await expect(hostProgram("git", { PATH: dirname(file) })).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("skips programs in a plain start folder below home", async () => {
      const hostProgram = await startIn(join(home, "plain"));
      const inside = await program(join(home, "plain", "bin"));
      const file = await program(join(home, "tools"));
      const env = { PATH: [dirname(inside), dirname(file)].join(delimiter) };
      expect((await hostProgram("git", env, checkout)).file).toBe(file);
    });

    it("skips programs in a start checkout that is the home folder", async () => {
      await mkdir(join(home, ".git"));
      const hostProgram = await startIn(home);
      const env = { PATH: [dirname(await program(join(home, "tools"))), dirname(await program(bin))].join(delimiter) };
      expect((await hostProgram("git", env, checkout)).file).toBe(join(bin, "git"));
    });

    it.each([
      ["the home folder", () => home],
      ["another checkout", () => start],
    ])("captures a home folder that GIT_WORK_TREE names when started in %s", async (_name, folder) => {
      const { spawn: realSpawn, execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      spawn.mockImplementation(realSpawn);
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      const file = await program(bin);
      const inside = await program(join(home, "tools"));
      for (const git of [file, inside]) await writeFile(git, `#!/bin/sh\nexec "${realGit}" "$@"\n`);
      await writeFile(join(home, "plain", "settings.txt"), "example\n");
      vi.stubEnv("GIT_DIR", join(root, "home.git"));
      vi.stubEnv("GIT_WORK_TREE", home);
      for (const args of [
        ["init", "--quiet"], ["add", "plain"],
        ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "one"],
      ]) execFileSync(realGit, args, { cwd: home });
      await expect(stat(join(home, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
      await startIn(folder());
      const { captureReview } = await import("./capture.js");
      vi.stubEnv("PATH", [dirname(inside), dirname(file)].join(delimiter));
      for (const repository of [home, join(home, "plain")]) {
        const review = await captureReview({ type: "repository", repository });
        expect(review.files.map((entry) => entry.afterContent?.toString())).toEqual(["example\n"]);
      }
      expect(new Set(spawn.mock.calls.map(([executable]) => executable))).toEqual(new Set([file]));
    });

    it.each([
      ["the home folder", () => home],
      ["another checkout", () => start],
    ])("skips programs in a home folder that Git works in when started in %s", async (_name, folder) => {
      const hostProgram = await startIn(folder());
      const env = { PATH: [dirname(await program(join(home, "tools"))), dirname(await program(bin))].join(delimiter) };
      expect((await hostProgram("git", env, home)).file).toBe(join(bin, "git"));
    });

    describe("with real Git", () => {
      let git: (folder: string, ...args: string[]) => string;

      beforeEach(async () => {
        const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
        for (const name of ["GIT_DIR", "GIT_WORK_TREE"]) vi.stubEnv(name, undefined);
        const file = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
        git = (cwd, ...args) => execFileSync(file, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).replace(/\n$/, "");
      });

      /** The checkout Git names for a folder, if it finds one. */
      const checkoutOf = (folder: string) => {
        try { return git(folder, "rev-parse", "--show-toplevel"); } catch { return undefined; }
      };

      /** Checks that Git names `project` for `folder`, and that the lookup passes over a program in it. */
      async function expectSkipped(project: string, folder: string, from: string) {
        expect(checkoutOf(folder)).toBe(project);
        const hostProgram = await startIn(from);
        const env = { ...process.env, PATH: [dirname(await program(join(project, "tools"))), dirname(await program(bin))].join(delimiter) };
        expect((await hostProgram("git", env, folder)).file).toBe(join(bin, "git"));
      }

      it("skips the work tree in the settings of a repository that GIT_DIR names", async () => {
        vi.stubEnv("GIT_DIR", join(root, "home.git"));
        vi.stubEnv("GIT_WORK_TREE", home);
        git(home, "init", "--quiet");
        vi.stubEnv("GIT_WORK_TREE", undefined);
        await expectSkipped(home, join(home, "plain"), home);
      });

      it.each([
        ["an absolute", () => `${root}/links/work/..`],
        ["a relative", () => "../../../links/work/.."],
      ])("follows a link before its parent in %s GIT_WORK_TREE", async (_name, value) => {
        git(root, "init", "--quiet", "--bare", "meta.git");
        await mkdir(join(home, "work", "nested"), { recursive: true });
        await mkdir(join(root, "links"));
        await symlink(join(home, "work", "nested"), join(root, "links", "work"), "dir");
        vi.stubEnv("GIT_DIR", join(root, "meta.git"));
        vi.stubEnv("GIT_WORK_TREE", value());
        await expectSkipped(join(home, "work"), join(home, "plain"), join(home, "plain"));
      });

      it("finds the checkout above an empty .git folder", async () => {
        const work = join(home, "work");
        await mkdir(join(work, "nested", ".git"), { recursive: true });
        git(work, "init", "--quiet");
        await expectSkipped(work, join(work, "nested"), join(home, "plain"));
      });

      it.each([
        ["config", "a tools; #1 \"folder\""],
        ["config.worktree", "tools"],
      ])("skips the work tree that a checkout names in its own %s", async (settings, name) => {
        const work = join(home, "work");
        const tree = join(root, name);
        for (const folder of [work, tree]) await mkdir(folder);
        git(work, "init", "--quiet");
        git(work, "config", "extensions.worktreeConfig", "true");
        git(work, "config", "--file", join(work, ".git", settings), "core.worktree", `../../../../${name}`);
        await expectSkipped(tree, work, join(home, "plain"));
      });

      it("keeps a non-breaking space at the end of a work tree in the settings", async () => {
        const work = join(home, "work");
        const tree = join(root, "tree\u00a0");
        for (const folder of [work, tree]) await mkdir(folder);
        git(work, "init", "--quiet");
        await appendFile(join(work, ".git", "config"), `[core]\n\tworktree = ${tree} \t\n`);
        await expectSkipped(tree, work, join(home, "plain"));
      });

      it("finds no program when the settings are too large to read", async () => {
        const work = join(home, "work");
        await mkdir(work);
        git(work, "init", "--quiet");
        await appendFile(join(work, ".git", "config"), `#${"x".repeat(1024 * 1024)}\n[core]\n\tworktree = ${root}\n`);
        const hostProgram = await startIn(join(home, "plain"));
        const env = { PATH: dirname(await program(bin)) };
        await expect(hostProgram("git", env, work)).rejects.toMatchObject({ code: "ENOENT" });
      });

      it.each([
        ["begins with a continued line", (tree: string) => `[core]\n\tworktree = \\\n\t\t${tree}\n`],
        ["ends with a continued line", (tree: string) => `[core]\n\tworktree = ${tree}\\\n\n`, "tree "],
        ["ends with a continued line and Windows line ends", (tree: string) => `[core]\r\n\tworktree = ${tree}\\\r\n\r\n`, "tree "],
        ["follows a comment with a line separator", (tree: string) => `[core]\n# one\u2028[two]\n\tworktree = ${tree}\n`],
        ["follows a comment with a paragraph separator", (tree: string) => `[core]\n# one\u2029[two]\n\tworktree = ${tree}\n`],
        ["follows a comment with a lone carriage return", (tree: string) => `[core]\n# one\r[two]\n\tworktree = ${tree}\n`],
        ["holds a line separator", (tree: string) => `[core]\n\tworktree = ${tree}\n`, "tree\u2028two"],
        ["ends at a NUL byte", (tree: string) => `[core]\n\tworktree = ${tree}\0/more\n`],
        ["stands before a NUL byte in a comment", (tree: string) => `[core]\n\tworktree = ${tree}\n# one\0two\n`],
      ])("finds no program when the work tree in the settings %s", async (_name, settings, name = "tree") => {
        const work = join(home, "work");
        const tree = join(root, name);
        for (const folder of [work, tree]) await mkdir(folder);
        git(work, "init", "--quiet");
        await appendFile(join(work, ".git", "config"), settings(tree));
        expect(checkoutOf(work)).toBe(tree);
        const hostProgram = await startIn(join(home, "plain"));
        const env = { ...process.env, PATH: [dirname(await program(join(tree, "tools"))), dirname(await program(bin))].join(delimiter) };
        await expect(hostProgram("git", env, work)).rejects.toMatchObject({ code: "ENOENT" });
      });

      // The first three and the last two took minutes when the time grew with the square of the length.
      it.each([
        ["[", "config", "", "["],
        ["an escaped quote in a header", "config", "", '[\\"'],
        ["a header name", "config", "", "[core "],
        ["a header with a quote", "config", "", '["'],
        ["a quote", "config", "", '"'],
        ["a quoted value", "config", "", 'a="'],
        ["an escaped quote in a value", "config", 'a="', 'b=\\"'],
        ["#", "config", "", "#"],
        [";", "config", "", ";"],
        ["=", "config", "", "="],
        ["a backslash", "config", "a=", "\\"],
        ["a letter", "config", "", "a"],
        ["a space inside a value", "config", "a=x", " "],
        ["a line end inside commondir", "commondir", "x", "\n"],
      ])("reads 1 MiB of %s without a long wait", async (_name, file, before, sign) => {
        const work = join(home, "work");
        await mkdir(work);
        git(work, "init", "--quiet");
        const text = before + sign.repeat(Math.floor((1024 * 1024 - before.length - 1) / sign.length));
        await writeFile(join(work, ".git", file), `${text}x`);
        const hostProgram = await startIn(join(home, "plain"));
        const found = await program(bin);
        const begin = performance.now();
        expect((await hostProgram("git", { PATH: bin }, work)).file).toBe(found);
        expect(performance.now() - begin).toBeLessThan(2_000);
      });

      it("takes no section from inside a damaged header", async () => {
        const work = join(home, "work");
        await mkdir(work);
        git(work, "init", "--quiet");
        // Git does not read this file here, so the damage does not stop it.
        await writeFile(join(work, ".git", "config.worktree"), `[[core]\n\tworktree = ${bin}\n`);
        expect(checkoutOf(work)).toBe(work);
        const hostProgram = await startIn(join(home, "plain"));
        const found = await program(bin);
        expect((await hostProgram("git", { PATH: bin }, work)).file).toBe(found);
      });

      it("reads past ordinary HEAD and config files at the top of a checkout", async () => {
        const work = join(home, "work");
        await mkdir(work);
        git(work, "init", "--quiet");
        await writeFile(join(work, "HEAD"), "ref: refs/heads/main\n");
        await writeFile(join(work, "config"), "x".repeat(1024 * 1024 + 1));
        await expectSkipped(work, work, join(home, "plain"));
      });

      it.each(["refs", "commondir"])("reads the settings of a folder that Git takes as a repository by its %s", async (part) => {
        const tree = join(root, "tree");
        await mkdir(tree);
        git(root, "init", "--quiet", "--bare", "meta.git");
        let config = join(root, "meta.git", "config");
        for (const [key, value] of [["core.bare", "false"], ["core.worktree", tree]] as const) git(root, "config", "--file", config, key, value);
        let folder = join(root, "meta.git");
        if (part === "commondir") {
          folder = join(root, "linked");
          await mkdir(folder);
          await writeFile(join(folder, "HEAD"), "ref: refs/heads/main\n");
          await writeFile(join(folder, "commondir"), "../meta.git\n");
          // Git takes a work tree for such a folder from its own settings only.
          git(root, "config", "--file", config, "--unset", "core.worktree");
          git(root, "config", "--file", config, "extensions.worktreeConfig", "true");
          config = join(folder, "config.worktree");
          git(root, "config", "--file", config, "core.worktree", tree);
        }
        await expectSkipped(tree, folder, join(home, "plain"));
        await appendFile(config, `#${"x".repeat(1024 * 1024)}\n`);
        expect(checkoutOf(folder)).toBe(tree);
        const hostProgram = await startIn(join(home, "plain"));
        await expect(hostProgram("git", { PATH: bin }, folder)).rejects.toMatchObject({ code: "ENOENT" });
      });

      it("reads the settings file it checked when a named pipe takes its place", async () => {
        const work = join(home, "work");
        const tree = join(root, "tree");
        for (const folder of [work, tree]) await mkdir(folder);
        git(work, "init", "--quiet");
        git(work, "config", "core.worktree", tree);
        expect(checkoutOf(work)).toBe(tree);
        const config = join(work, ".git", "config");
        const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
        const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        let exchanged = 0;
        // The first look at the file is right, and the pipe is there straight after it.
        const thenExchange = <T>(look: (file: string, ...rest: never[]) => Promise<T>) => async (file: string, ...rest: never[]) => {
          const result = await look(file, ...rest);
          if (file === config && exchanged++ === 0) {
            await rm(config);
            execFileSync("mkfifo", [config]);
          }
          return result;
        };
        vi.mocked(stat).mockImplementation(thenExchange(real.stat as never) as never);
        vi.mocked(open).mockImplementation(thenExchange(real.open as never) as never);
        try {
          const hostProgram = await startIn(join(home, "plain"));
          const env = { PATH: [dirname(await program(join(tree, "tools"))), dirname(await program(bin))].join(delimiter) };
          expect((await hostProgram("git", env, work)).file).toBe(join(bin, "git"));
          expect(exchanged).toBe(1);
        } finally {
          vi.mocked(stat).mockImplementation(real.stat);
          vi.mocked(open).mockImplementation(real.open);
        }
      }, 5_000);

      it.each(["config", ".git/config", ".git/config.worktree"])("does not wait for a named pipe at %s", async (name) => {
        const work = join(home, "work");
        await mkdir(work);
        git(work, "init", "--quiet");
        await writeFile(join(work, "HEAD"), "");
        await mkdir(join(work, "refs"));
        await rm(join(work, name), { force: true });
        const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
        execFileSync("mkfifo", [join(work, name)]);
        const hostProgram = await startIn(join(home, "plain"));
        const file = await program(bin);
        expect((await hostProgram("git", { PATH: bin }, work)).file).toBe(file);
      }, 5_000);

      it("skips the work tree of a repository that a .git file names", async () => {
        const work = join(home, "work");
        const tree = join(root, "tree");
        for (const folder of [work, tree]) await mkdir(folder);
        git(work, "init", "--quiet", "--separate-git-dir", join(root, "separate.git"));
        git(work, "config", "core.worktree", "../tree");
        await expectSkipped(tree, work, join(home, "plain"));
      });

      it("skips programs in every checkout Git names, for each start, capture and setting", async () => {
        const work = join(home, "work");
        const nested = join(work, "nested");
        const other = join(root, "other");
        const elsewhere = join(root, "elsewhere");
        for (const folder of [nested, other, elsewhere, join(root, "links")]) await mkdir(folder, { recursive: true });
        for (const folder of [work, elsewhere]) git(folder, "init", "--quiet");
        await symlink(nested, join(root, "links", "work"), "dir");
        await symlink(join(home, "plain"), join(root, "links", "home"), "dir");
        await symlink(await mkdir(join(other, "nested"), { recursive: true }) ?? other, join(root, "links", "other"), "dir");
        const folders = [home, work, nested, join(home, "plain"), other, elsewhere];
        for (const folder of [...folders, bin]) await program(join(folder, "tools"));
        const safe = join(bin, "tools", "git");

        const markers: Record<string, (folder: string) => Promise<unknown> | string> = {
          none: async () => undefined,
          folder: (folder) => git(folder, "init", "--quiet"),
          file: (folder) => git(folder, "init", "--quiet", "--separate-git-dir", join(root, "separate.git")),
          empty: (folder) => mkdir(join(folder, ".git")),
        };
        const captures = [[home, home, "home"], [nested, work, "work"], [other, other, "other"]] as const;
        const forms = ["absolute", "relative", "linked"] as const;
        const rows = captures.flatMap(([capture, tree, link]) => Object.keys(markers).flatMap((marker) =>
          [undefined, ...forms].flatMap((gitDir) => [undefined, ...forms].flatMap((workTree) =>
            [home, parse(home).root, join(home, "plain"), elsewhere].map((from) => ({ capture, tree, link, marker, gitDir, workTree, from }))))));

        const wrong: string[] = [];
        let prepared = "";
        const named = new Map<string, string | undefined>();
        const namedFor = (folder: string, settings: string) => {
          const key = `${folder} ${settings}`;
          if (!named.has(key)) named.set(key, checkoutOf(folder));
          return named.get(key);
        };
        for (const { capture, tree, link, marker, gitDir, workTree, from } of rows) {
          vi.stubEnv("GIT_DIR", undefined);
          vi.stubEnv("GIT_WORK_TREE", undefined);
          if (prepared !== `${capture} ${marker}`) {
            prepared = `${capture} ${marker}`;
            for (const folder of [home, nested, other]) await rm(join(folder, ".git"), { recursive: true, force: true });
            for (const name of ["separate.git", "meta.git"]) await rm(join(root, name), { recursive: true, force: true });
            await markers[marker]!(capture);
            git(root, "init", "--quiet", "--bare", "meta.git");
            git(root, "--git-dir=meta.git", "config", "core.bare", "false");
            git(root, "--git-dir=meta.git", "config", "core.worktree", tree);
          }
          const values = (target: string, linked: string) => ({ absolute: target, relative: relative(capture, target) || ".", linked });
          if (gitDir) vi.stubEnv("GIT_DIR", values(join(root, "meta.git"), `${root}/links/../meta.git`)[gitDir]);
          if (workTree) vi.stubEnv("GIT_WORK_TREE", values(tree, `${root}/links/${link}/..`)[workTree]);
          const settings = `${capture} ${marker} ${gitDir} ${workTree}`;
          const projects = [capture, from].map((folder) => namedFor(folder, settings)).filter((project) => project !== undefined);
          const inside = folders.filter((folder) => projects.some((project) => !relative(project, folder).startsWith("..")));
          vi.resetModules();
          const hostProgram = await startIn(from);
          for (const folder of inside) {
            const env = { ...process.env, PATH: [join(folder, "tools"), dirname(safe)].join(delimiter) };
            const { file } = await hostProgram("git", env, capture).catch(() => ({ file: "none" }));
            if (file !== safe && file !== "none") wrong.push(JSON.stringify({ file, from, capture, marker, gitDir, workTree }).replaceAll(root, ""));
          }
        }
        expect(wrong).toEqual([]);
      }, 120_000);
    });

    it("looks at the working folder again when the caller's link has moved", async () => {
      const folder = join(home, "plain", "nested");
      const link = join(root, "caller");
      await mkdir(folder);
      await symlink(folder, link, "dir");
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(join(start, "subfolder"));
      vi.stubEnv("DIFFPANEL_LAUNCHER_CWD", link);
      const { hostProgram } = await import("./program-lookup.js");
      cwd.mockReturnValue(folder);
      const inside = await program(join(home, "plain", "tools"), "xdg-open");
      const outside = await program(bin, "xdg-open");
      const env = { PATH: [dirname(inside), dirname(outside)].join(delimiter) };
      expect((await hostProgram("xdg-open", env)).file).toBe(inside);
      await rm(link);
      await symlink(checkout, link, "dir");
      await writeFile(join(home, "plain", ".git"), "gitdir: test\n");
      expect((await hostProgram("xdg-open", env)).file).toBe(outside);
    });

    it("looks at the start folder again without an operation folder", async () => {
      const folder = join(home, "plain", "nested");
      await mkdir(folder);
      const hostProgram = await startIn(folder);
      const inside = await program(join(home, "plain", "tools"), "xdg-open");
      const outside = await program(bin, "xdg-open");
      const env = { PATH: [dirname(inside), dirname(outside)].join(delimiter) };
      expect((await hostProgram("xdg-open", env)).file).toBe(inside);
      await writeFile(join(home, "plain", ".git"), "gitdir: test\n");
      expect((await hostProgram("xdg-open", env)).file).toBe(outside);
    });

    it("reads a relative GIT_WORK_TREE from the caller's folder only", async () => {
      const packageFolder = join(home, "workspace", "package");
      await mkdir(join(packageFolder, "task"), { recursive: true });
      vi.spyOn(process, "cwd").mockReturnValue(packageFolder);
      vi.stubEnv("DIFFPANEL_LAUNCHER_CWD", join(packageFolder, "task"));
      vi.stubEnv("GIT_WORK_TREE", "../..");
      const { hostProgram } = await import("./program-lookup.js");
      const inside = await program(join(home, "workspace", "tools"), "xdg-open");
      const outside = await program(join(home, "tools"), "xdg-open");
      const env = { PATH: [dirname(inside), dirname(outside)].join(delimiter) };
      expect((await hostProgram("xdg-open", env)).file).toBe(outside);
    });
  });

  it.each(["", undefined])("reports unavailable Git with PATH %s", async (path) => {
    const { captureReview } = await import("./capture.js");
    vi.stubEnv("PATH", path);
    await expect(captureReview({ type: "repository", repository: checkout })).rejects.toMatchObject({
      code: "ENOENT", message: "Git was not found. Install Git and add its installation directory to PATH.",
    });
    expect(spawn).not.toHaveBeenCalled();
  });
});

it.each([
  ["a drive-qualified entry", "C:\\Program Files\\Git\\bin", '"C:\\Program Files\\Git\\bin"'],
  ["an entry with a quoted semicolon", "C:\\Tools;Git\\bin", '"C:\\Tools;Git\\bin"'],
  ["an entry with a quoted folder name", "C:\\Tools;Git\\bin", 'C:\\"Tools;Git"\\bin'],
])("starts git.exe from %s on a Windows PATH", async (_name, winBin, entry) => {
  const { runProcess } = await import("./process.js");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  const winCheckout = "C:\\Work\\repo";
  const file = `${winBin}\\git.exe`;
  vi.stubEnv("PATH", `\\tools;${winCheckout.toUpperCase()};${entry};C:\\Later`);
  vi.mocked(realpath).mockImplementation(async (value) => String(value));
  vi.mocked(stat).mockResolvedValue({ isFile: () => true, isDirectory: () => false } as Awaited<ReturnType<typeof stat>>);
  vi.mocked(access).mockResolvedValue(undefined);
  spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    process.nextTick(() => child.emit("close", 0));
    return child;
  });
  try {
    await runProcess("git", ["status"], winCheckout);
    expect(spawn).toHaveBeenCalledWith(file, ["status"], expect.objectContaining({ cwd: winCheckout, detached: false }));
  } finally {
    Object.defineProperty(process, "platform", platform);
    vi.mocked(realpath).mockReset();
    vi.mocked(stat).mockReset();
    vi.mocked(access).mockReset();
  }
});

describe("on a simulated Windows host", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

  beforeEach(() => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    vi.mocked(realpath).mockImplementation(async (value) => String(value));
    vi.mocked(stat).mockImplementation((async (value: string) => {
      if (!value.endsWith(".exe") && value !== "D:\\repo\\.git") throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return { isFile: () => true, isDirectory: () => false };
    }) as unknown as typeof stat);
    vi.mocked(access).mockResolvedValue(undefined);
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    for (const mock of [realpath, stat, access, open]) vi.mocked(mock).mockReset();
  });

  async function startIn(folder: string) {
    vi.spyOn(process, "cwd").mockReturnValue(folder);
    vi.stubEnv("DIFFPANEL_LAUNCHER_CWD", folder);
    return (await import("./program-lookup.js")).hostProgram;
  }

  it("reads a GIT_WORK_TREE without a drive letter on the drive Git works on", async () => {
    const hostProgram = await startIn("C:\\start");
    const env = { Path: "D:\\work\\tools;C:\\Git\\cmd", GIT_WORK_TREE: "\\work" };
    expect((await hostProgram("git", env, "D:\\repo")).file).toBe("C:\\Git\\cmd\\git.exe");
  });

  it.each([
    ["ends at", "D:/tree\0/more\n"],
    ["stands before", "D:/tree\n# one\0two\n"],
  ])("skips a work tree on another drive that %s a NUL byte", async (_name, value) => {
    const text = `[core]\n\tworktree = ${value}`;
    vi.mocked(open).mockImplementation((async (file: string) => {
      if (file !== "C:\\meta\\config") throw new Error("missing");
      return { stat: async () => ({ isFile: () => true, size: text.length }), readFile: async () => text, close: async () => undefined };
    }) as never);
    const hostProgram = await startIn("E:\\start");
    const env = { Path: "C:\\one;D:\\tree\\tools;D:\\Git\\cmd", GIT_DIR: "C:\\meta" };
    expect((await hostProgram("git", env, "C:\\work")).file).toBe("D:\\Git\\cmd\\git.exe");
  });

  it("finds no program when started in the root of the drive", async () => {
    const hostProgram = await startIn("C:\\");
    const env = { Path: "C:\\work\\tools;C:\\Windows\\system32;C:\\Program Files\\Git\\cmd", ProgramFiles: "C:\\Program Files" };
    await expect(hostProgram("rundll32.exe", env)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(hostProgram("git", env, "D:\\repo")).rejects.toMatchObject({ code: "ENOENT", message: expect.stringContaining("Git was not found") });
  });
});
