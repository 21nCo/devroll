// `npx diffpanel` from this checkout: the diffpanel package's command (products/diffpanel/core/bin) finds this CLI at
// its own version and runs it. It lives here, not in the core, because the core cannot depend on the CLI that depends on
// it; this package's own manifest (its `exports` lets Node.js resolve it by name from this folder) is the installed copy.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const coreDir = resolve(packageDir, "..", "core");
const frontDoor = join(coreDir, "bin", "diffpanel.mjs");
const readVersion = async (dir: string) => (JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { version: string }).version;

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporary(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

/**
 * Runs `file` with `args` in `cwd`: without NODE_PATH (pnpm's shims set it) and with an npm that does not exist, so a
 * run that does not find this CLI installed fails instead of fetching one.
 */
function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const merged: NodeJS.ProcessEnv = { ...process.env, npm_execpath: join(cwd, "missing", "npm-cli.js"), ...env };
  delete merged.NODE_PATH;
  return spawnSync(process.execPath, [file, ...args], { cwd, encoding: "utf8", env: merged });
}

describe("the diffpanel command", () => {
  it("is at the same version as this CLI", async () => {
    expect(await readVersion(coreDir)).toBe(await readVersion(packageDir));
  });

  it("runs this CLI, which prints its own version", async () => {
    const result = run(frontDoor, ["--version"], packageDir);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(await readVersion(packageDir));
  });

  it("runs this CLI's commands: --help and doctor", async () => {
    const help = run(frontDoor, ["--help"], packageDir);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: diffpanel");
    for (const command of ["prep", "publish", "validate", "list", "doctor"]) expect(help.stdout).toContain(command);
    const home = await temporary("diffpanel-front-door-home-");
    const doctor = run(frontDoor, ["doctor", "--json"], packageDir, { DIFFPANEL_HOME: home });
    expect(doctor.stderr).toBe("");
    expect(doctor.status).toBe(0);
    expect(JSON.parse(doctor.stdout)).toMatchObject({ ok: true, home, runs: 0 });
  });
});

describe("DIFFPANEL_LAUNCHER_CWD", () => {
  it("runs the CLI in the folder the diffpanel command ran in", async () => {
    const repository = await temporary("diffpanel-launcher-cwd-repo-");
    const home = await temporary("diffpanel-launcher-cwd-home-");
    const git = (...args: string[]) => expect(spawnSync("git", args, { cwd: repository }).status).toBe(0);
    git("init", "-b", "main");
    git("config", "user.email", "diffpanel@example.com");
    git("config", "user.name", "Diffpanel Test");
    await writeFile(join(repository, "example.ts"), "export const value = 1;\n");
    git("add", "example.ts");
    git("commit", "-m", "initial");
    await writeFile(join(repository, "example.ts"), "export const value = 2;\n");
    // Started elsewhere, as npm exec starts it in a workspace package's folder; no --repository, so the current folder.
    const result = run(join(packageDir, "dist", "index.js"), ["prep", "--worktree", "--json"], home, {
      DIFFPANEL_HOME: home,
      DIFFPANEL_LAUNCHER_CWD: repository,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect((JSON.parse(result.stdout) as { repositoryRoot: string }).repositoryRoot).toBe(repository);
  });
});
