// The diffpanel package's command (products/diffpanel/core/bin), installed next to this CLI, finds it at its own version
// and runs it. It lives here, not in the core, because the core cannot depend on the CLI that depends on it.
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const coreDir = resolve(packageDir, "..", "core");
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

/** A folder whose `npm` exits 97 and says so: first on PATH, it stands in for npm. */
let npmStubDir = "";
/** The diffpanel package's command, in an installation that has a link to this CLI beside it. */
let frontDoor = "";
const NPM_STUB_MESSAGE = "npm stub: the launcher tried to fetch @diffpanel/cli";

beforeAll(async () => {
  npmStubDir = await realpath(await mkdtemp(join(tmpdir(), "diffpanel-front-door-npm-")));
  // As Node.js installs npm: a link to npm-cli.js, or on Windows npm.cmd with npm-cli.js in node_modules beside it.
  const npmCli = join(npmStubDir, "node_modules", "npm", "bin", "npm-cli.js");
  await mkdir(dirname(npmCli), { recursive: true });
  await writeFile(npmCli, `process.stderr.write(${JSON.stringify(NPM_STUB_MESSAGE + "\n")});\nprocess.exit(97);\n`);
  if (process.platform === "win32") await writeFile(join(npmStubDir, "npm.cmd"), "@exit /b 97\r\n");
  else await symlink(npmCli, join(npmStubDir, "npm"));
  const modules = join(npmStubDir, "installation", "node_modules");
  for (const part of ["bin", "dist", "package.json"]) await cp(join(coreDir, part), join(modules, "diffpanel", part), { recursive: true });
  await mkdir(join(modules, "@diffpanel"));
  await symlink(packageDir, join(modules, "@diffpanel", "cli"), "junction");
  frontDoor = join(modules, "diffpanel", "bin", "diffpanel.mjs");
});

afterAll(async () => {
  if (npmStubDir) await rm(npmStubDir, { recursive: true, force: true });
});

/**
 * Runs `file` with `args` in `cwd`: with a failing `npm` first on PATH and a data folder of the test's own, so a run
 * that does not find this CLI installed fails instead of fetching one.
 */
function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const merged: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${npmStubDir}${delimiter}${process.env.PATH ?? ""}`,
    XDG_DATA_HOME: join(npmStubDir, "data"),
    LOCALAPPDATA: join(npmStubDir, "data"),
    ...env,
  };
  const result = spawnSync(process.execPath, [file, ...args], { cwd, encoding: "utf8", env: merged });
  expect(result.stderr).not.toContain(NPM_STUB_MESSAGE);
  return result;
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
  it("stops when the folder the diffpanel command ran in is gone", async () => {
    const home = await temporary("diffpanel-launcher-cwd-gone-home-");
    const gone = join(home, "removed-folder");
    const result = run(join(packageDir, "dist", "index.js"), ["prep", "--worktree", "--json"], home, {
      DIFFPANEL_HOME: home,
      DIFFPANEL_LAUNCHER_CWD: gone,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`diffpanel: cannot return to ${gone}`);
  });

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
