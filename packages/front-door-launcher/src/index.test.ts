import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { binFile as binFileOf, callerFolder, dataFolder, findNpmCli, installFolders, installedCli as installedCliOf, npmEnvironment, npmFetchArgs, projectFolder, userPath, versionFolder, type LauncherConfig, type Manifest } from "./index.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const windows = process.platform === "win32";
/** A front door's command, set up as each front door sets up its own (whose tests check their constants). */
const config: LauncherConfig = { cliPackage: "@sample/cli", cliBin: "sample" };
/** The stand-in front door's version, which is the CLI version its command runs. */
const version = "1.2.3";
const binFile = (dir: string, manifest: Manifest) => binFileOf(config, dir, manifest);
const installedCli = (cliVersion: string, dir: string) => installedCliOf(config, cliVersion, dir);

let temporary: string;
/**
 * This package's launcher, bundled from its source for this test run alone: a `pnpm --filter <pkg>... build` another
 * package's tests run at the same time rebuilds dist, which this test then never loads.
 */
let bundleDir: string;
let launcherUrl: string;

beforeAll(async () => {
  bundleDir = await mkdtemp(join(tmpdir(), "front-door-launcher-bundle-"));
  const outfile = join(bundleDir, "launcher.mjs");
  await build({ entryPoints: [join(packageDir, "src", "index.ts")], outfile, bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent" });
  launcherUrl = pathToFileURL(outfile).href;
});

afterAll(async () => {
  await rm(bundleDir, { recursive: true, force: true });
});

beforeEach(async () => {
  // Resolved, as Node.js reports module paths (/var is a link to /private/var on macOS).
  temporary = await realpath(await mkdtemp(join(tmpdir(), "front-door-launcher-")));
  await mkdir(join(temporary, "work"));
});

afterEach(async () => {
  await rm(temporary, { recursive: true, force: true });
});

/** A stand-in @sample/cli in `<folder>/node_modules`, whose command prints its file and arguments as JSON. */
async function fakeCli(folder: string, cliVersion: string, script = "process.stdout.write(JSON.stringify({ file: process.argv[1], args: process.argv.slice(2) }));\n"): Promise<string> {
  const dir = join(folder, "node_modules", "@sample", "cli");
  await mkdir(join(dir, "dist"), { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "@sample/cli", version: cliVersion, type: "module", bin: { sample: "./dist/cli.js" }, exports: { "./package.json": "./package.json" } }));
  await writeFile(join(dir, "dist", "cli.js"), script);
  return join(dir, "dist", "cli.js");
}

/**
 * A stand-in front door at `version`, installed in `<folder>/node_modules/sample`: its command runs this package's
 * launcher (bundled for this run), as the devroll, iterbar and diffpanel commands run theirs.
 */
async function installCopy(folder: string, settings: LauncherConfig = config): Promise<string> {
  const target = join(folder, "node_modules", "sample");
  await mkdir(join(target, "bin"), { recursive: true });
  await writeFile(join(target, "package.json"), JSON.stringify({ name: "sample", version, type: "module", bin: { sample: "./bin/sample.mjs" } }));
  await writeFile(join(target, "bin", "sample.mjs"), `#!/usr/bin/env node\nimport { createLauncher } from ${JSON.stringify(launcherUrl)};\n`
    + `await createLauncher({ ...${JSON.stringify(settings)}, verifyInstall: ${settings.verifyInstall ?? "undefined"} }).run(new URL("../package.json", import.meta.url));\n`, { mode: 0o755 });
  return join(target, "bin", "sample.mjs");
}

/**
 * A stand-in npm: it logs every call's arguments, folder, pid and settings to FAKE_NPM_LOG, and `install` puts the
 * package in FAKE_NPM_PACKAGE into the folder it runs in. Modes: "fail" fails as npm does when it cannot fetch, "hang"
 * records the stop signal it gets (after setting its handlers, before logging its call), "both" installs only once two
 * starts are fetching, "empty" installs nothing, "shared-install" and "shared-rebuild" let the group
 * write to the folder in that step.
 */
const FAKE_NPM = `const fs = require("node:fs");
const path = require("node:path");
const log = process.env.FAKE_NPM_LOG;
const mode = process.env.FAKE_NPM_MODE;
if (mode === "hang") {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      fs.appendFileSync(log + ".signals", signal + "\\n");
      process.exit(1);
    });
  }
}
const project = JSON.parse(fs.readFileSync("package.json", "utf8"));
fs.appendFileSync(log, JSON.stringify({
  args: process.argv.slice(2), cwd: process.cwd(), pid: process.pid, project,
  node: (process.env.PATH ?? process.env.Path).split(path.delimiter).map((folder) => path.join(folder, path.basename(process.execPath))).find((file) => fs.existsSync(file)),
  settings: Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(npm_config_registry|node_options)$/i.test(name))),
}) + "\\n");
process.stdout.write("added 1 package\\n");
(async () => {
  if (mode === "fail") {
    process.stderr.write("npm error 404 Not Found\\n");
    process.exit(7);
  }
  if (mode === "hang") return void setTimeout(() => process.exit(98), 5000);
  if (mode === "shared-" + process.argv[2]) fs.chmodSync(".", 0o775);
  if (process.argv[2] !== "install" || mode === "empty") return;
  for (let wait = 0; mode === "both" && wait < 200 && fs.readFileSync(log, "utf8").trim().split("\\n").length < 2; wait += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  fs.cpSync(process.env.FAKE_NPM_PACKAGE, path.join("node_modules", "@sample", "cli"), { recursive: true });
})();
`;

/** Puts `npmCli` in a new folder as the `npm` command, as Node.js installs it; returns the folder, for PATH. */
async function npmCommand(name: string, npmCli?: string): Promise<string> {
  const folder = join(temporary, name);
  const file = windows ? join(folder, "node_modules", "npm", "bin", "npm-cli.js") : join(folder, "lib", "npm-cli.js");
  await mkdir(dirname(file), { recursive: true });
  if (npmCli) await writeFile(file, `require(${JSON.stringify(npmCli)});\n`);
  else await writeFile(file, FAKE_NPM);
  await writeFile(join(dirname(file), "package.json"), JSON.stringify({ type: "commonjs" }));
  if (windows) await writeFile(join(folder, "npm.cmd"), "@exit /b 99\r\n");
  else await symlink(npmCli ?? file, join(folder, "npm"));
  return folder;
}

/** Sets the stand-in npm up, which "fetches" a CLI with `script`; `env` is what a command needs to use it. */
async function fakeNpm(mode: "run" | "fail" | "hang" | "both" | "empty" | "shared-install" | "shared-rebuild" = "run", script?: string): Promise<{ env: NodeJS.ProcessEnv; log: string }> {
  const folder = await npmCommand("npm");
  const log = join(temporary, "npm-calls.json");
  const published = await fakeCli(join(temporary, "published"), version, script);
  return { log, env: {
    PATH: [folder, process.env.PATH ?? ""].join(delimiter),
    FAKE_NPM_LOG: log, FAKE_NPM_MODE: mode, FAKE_NPM_PACKAGE: dirname(dirname(published)),
  } };
}

/** Where the launcher keeps the versions of the CLI it fetched, in a test. */
const versions = () => join(temporary, "data", "devroll", "cli", "@sample", "cli");
/** The command file of the CLI it fetched. */
const fetchedFile = () => join(versions(), version, "node_modules", "@sample", "cli", "dist", "cli.js");

/**
 * The environment of a command run in a test: with a data folder of its own, and without what a package manager that
 * runs these tests set (its marks would make the launcher drop settings a test gives it).
 */
function testEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const own = { XDG_DATA_HOME: join(temporary, "data"), LOCALAPPDATA: join(temporary, "data"), ...env };
  // Windows ignores the case of names and a child gets the first in sorted order: drop every inherited name an
  // override names in any case.
  const overrides = new Set(Object.keys(own).map((name) => name.toUpperCase()));
  const inherited = Object.entries(process.env).filter(([name]) => !overrides.has(name.toUpperCase()) && !/^(npm_|NODE_PATH$|NODE_OPTIONS$|INIT_CWD$)/iu.test(name));
  return { ...Object.fromEntries(inherited), ...own };
}

/** The fake npm's calls, in order. */
type NpmCall = { args: string[]; cwd: string; pid: number; project: unknown; node: string; settings: Record<string, string> };

async function npmCalls(log: string): Promise<NpmCall[]> {
  if (!existsSync(log)) return [];
  return (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as NpmCall);
}

/** Runs a command in `cwd`, by default an empty project of the test's own. */
function runBin(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string = join(temporary, "work")) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: testEnv(env), cwd, timeout: 10_000 });
}

/** Starts a command, sends it `signal` once the file `ready` exists, and returns how it ended. */
async function stopLauncher(bin: string, env: NodeJS.ProcessEnv, ready: string, signal: NodeJS.Signals, cwd: string = join(temporary, "work")) {
  const launcher = spawn(process.execPath, [bin, "mcp"], { cwd, env: testEnv(env), stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  launcher.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const ended = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => launcher.once("close", (code, endedBy) => resolve([code, endedBy])));
  try {
    const deadline = Date.now() + 15_000;
    while (!existsSync(ready) && launcher.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(ready), stderr).toBe(true);
    expect(launcher.kill(signal)).toBe(true);
    const [code, endedBy] = await ended;
    return { code, signal: endedBy, stderr };
  } finally {
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill();
    await ended;
  }
}

/** A CLI that writes `ready`, then records the stop signals it gets there and ends by itself with status 5. */
const stoppableCli = (ready: string) => `
import { appendFileSync, writeFileSync } from "node:fs";
const ready = ${JSON.stringify(ready)};
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
  appendFileSync(ready, signal + "\\n");
  setTimeout(() => process.exit(5), 100);
});
setTimeout(() => process.exit(98), 15_000);
writeFileSync(ready, process.pid + "\\n");
`;

describe("binFile", () => {
  it("returns the CLI's command inside the package", () => {
    expect(binFile("/p", { bin: { sample: "./dist/cli.js" } })).toBe(resolve("/p/dist/cli.js"));
    expect(binFile("/p", { bin: { sample: "..x/cli.js" } })).toBe(resolve("/p/..x/cli.js"));
  });

  it("refuses a missing command or one outside the package", () => {
    expect(binFile("/p", {})).toBeUndefined();
    expect(binFile("/p", { bin: "./dist/cli.js" })).toBeUndefined();
    expect(binFile("/p", { bin: { other: "./dist/cli.js" } })).toBeUndefined();
    expect(binFile("/p", { bin: { sample: "../cli.js" } })).toBeUndefined();
    expect(binFile("/p", { bin: { sample: "." } })).toBeUndefined();
    expect(binFile("/p", { bin: { sample: "/elsewhere/cli.js" } })).toBeUndefined();
  });
});

describe("installFolders", () => {
  it("lists the node_modules folders of the installation, up to the outermost one", () => {
    if (windows) return;
    expect(installFolders("/usr/lib/node_modules/sample")).toEqual(["/usr/lib/node_modules/sample/node_modules", "/usr/lib/node_modules"]);
    expect(installFolders("/p/node_modules/.pnpm/sample@1/node_modules/sample")).toEqual([
      "/p/node_modules/.pnpm/sample@1/node_modules/sample/node_modules", "/p/node_modules/.pnpm/sample@1/node_modules",
      "/p/node_modules/.pnpm/node_modules", "/p/node_modules",
    ]);
  });

  it("lists only the package's own folder when it is in no node_modules folder", () => {
    expect(installFolders(resolve("/work/devroll/packages/sample"))).toEqual([resolve("/work/devroll/packages/sample/node_modules")]);
  });
});

describe("installedCli", () => {
  const frontDoor = () => join(temporary, "node_modules", "sample");

  it("finds the CLI installed next to the package at the same version only", async () => {
    const file = await fakeCli(temporary, version);
    expect(installedCli(version, frontDoor())).toBe(file);
    expect(installedCli("9.9.9", frontDoor())).toBeUndefined();
  });

  it("finds the CLI pnpm links into the project beside the package's own folder", async () => {
    const file = await fakeCli(join(temporary, "node_modules", ".pnpm", "@sample+cli@1.2.3"), version);
    await mkdir(join(temporary, "node_modules", "@sample"), { recursive: true });
    await symlink(dirname(dirname(file)), join(temporary, "node_modules", "@sample", "cli"), "junction");
    expect(installedCli(version, join(temporary, "node_modules", ".pnpm", "sample@1.2.3", "node_modules", "sample"))).toBe(file);
  });

  it("ignores an installed copy whose command file is missing", async () => {
    await rm(await fakeCli(temporary, version));
    expect(installedCli(version, frontDoor())).toBeUndefined();
  });

  it("ignores a CLI in a folder above the installation", async () => {
    await fakeCli(temporary, version);
    expect(installedCli(version, join(temporary, "lib", "node_modules", "sample"))).toBeUndefined();
    expect(installedCli(version, join(temporary, "checkout", "sample"))).toBeUndefined();
  });
});

describe("callerFolder", () => {
  const npx = () => ({ npm_command: "exec", npm_lifecycle_event: "npx", npm_lifecycle_script: '"sample"', npm_package_json: join(temporary, "package.json") });

  it("takes INIT_CWD when npx started the command in a folder above it", async () => {
    const subfolder = join(temporary, "reviews");
    await mkdir(subfolder);
    // npm quotes the command bare, in double quotes or in single quotes (npm 11.19 on Linux), by version.
    for (const script of ["sample", '"sample"', "'sample'"]) {
      expect(callerFolder("sample", { ...npx(), npm_lifecycle_script: script, INIT_CWD: subfolder }, temporary), script).toBe(subfolder);
    }
  });

  it("keeps the folder npm started the command in otherwise", async () => {
    const subfolder = join(temporary, "reviews");
    await mkdir(subfolder);
    const sibling = join(dirname(temporary), "elsewhere");
    for (const env of [
      { INIT_CWD: subfolder },
      { npm_command: "run-script", npm_lifecycle_event: "review", INIT_CWD: subfolder },
      { npm_command: "exec", npm_lifecycle_event: "review", INIT_CWD: subfolder },
      { ...npx() },
      { ...npx(), INIT_CWD: "reviews" },
      { ...npx(), INIT_CWD: temporary },
      { ...npx(), INIT_CWD: dirname(temporary) },
      { ...npx(), INIT_CWD: sibling },
      { ...npx(), INIT_CWD: join(temporary, "missing") },
      // Inherited from an npx that started another command, which started this one in a folder above.
      { ...npx(), npm_package_json: join(subfolder, "package.json"), INIT_CWD: subfolder },
      { ...npx(), npm_package_json: undefined, INIT_CWD: subfolder },
      // npm ran another command (npx -c, or a wrapper that starts this one).
      { ...npx(), npm_lifecycle_script: "node workspace-check.mjs", INIT_CWD: subfolder },
      { ...npx(), npm_lifecycle_script: "cd .. && sample check", INIT_CWD: subfolder },
    ]) expect(callerFolder("sample", env, temporary), JSON.stringify(env)).toBe(temporary);
  });
});

describe("projectFolder", () => {
  it("uses the outermost enclosing Git checkout, or the folder when there is no project", async () => {
    const checkout = join(temporary, "checkout");
    const nested = join(checkout, "vendor", "nested", "src");
    await mkdir(join(nested, "..", ".git"), { recursive: true });
    expect(projectFolder(nested, join(temporary, "home"))).toBe(dirname(nested));
    await writeFile(join(checkout, ".git"), "gitdir: elsewhere\n");
    expect(projectFolder(nested, join(temporary, "home"))).toBe(checkout);
    expect(projectFolder(join(temporary, "work"), join(temporary, "home"))).toBe(join(temporary, "work"));
  });

  it("keeps a fetched CLI outside the outermost npm project when started in a subfolder outside Git", async () => {
    const project = join(temporary, "project");
    const nested = join(project, "nested");
    const source = join(nested, "src");
    const data = join(project, ".cache");
    const home = join(temporary, "home");
    await mkdir(source, { recursive: true });
    await writeFile(join(project, "package.json"), "{}");
    await writeFile(join(nested, "package.json"), "{}");
    expect(projectFolder(source, home)).toBe(project);
    const userData = dataFolder({}, home, project);
    const bin = await installCopy(temporary);
    const { env } = await fakeNpm();
    const result = runBin(bin, [], { ...env, XDG_DATA_HOME: data, LOCALAPPDATA: data, HOME: home, USERPROFILE: home }, source);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).file).toBe(join(userData, "@sample", "cli", version, "node_modules", "@sample", "cli", "dist", "cli.js"));
    expect(existsSync(data)).toBe(false);
  });

  it("is never the home folder or one above it", async () => {
    const project = join(temporary, "work", "project");
    await mkdir(project);
    await mkdir(join(temporary, "work", ".git"));
    expect(projectFolder(project, join(temporary, "work"))).toBe(project);
    expect(projectFolder(join(temporary, "work"), join(temporary, "work"))).toBeUndefined();
    expect(projectFolder(temporary, join(temporary, "work"))).toBeUndefined();
  });
});

describe("userPath", () => {
  it("leaves out entries that are empty, relative or in a node_modules folder", () => {
    expect(userPath({ PATH: "/p/node_modules/.bin:/usr/bin::bin:./x:/p/node_modules:/p/x/../node_modules/.bin:/opt/node_modules_x/bin" }, undefined, "linux"))
      .toEqual(["/usr/bin", "/opt/node_modules_x/bin"]);
    expect(userPath({ Path: "C:\\p\\Node_Modules\\.bin;C:\\node;;bin;\\tools;C:tools;\\\\server\\tools" }, undefined, "win32")).toEqual(["C:\\node", "\\\\server\\tools"]);
    expect(userPath({}, undefined, "linux")).toEqual([]);
  });

  it("leaves out the folders of the project the command is run in, also through a link", async () => {
    const project = join(temporary, "work");
    await mkdir(join(project, "bin"));
    await mkdir(join(temporary, "work-tools"));
    await symlink(join(project, "bin"), join(temporary, "linked"), "junction");
    const PATH = [join(project, "bin"), project, join(temporary, "linked"), join(temporary, "work-tools")].join(delimiter);
    expect(userPath({ PATH }, project)).toEqual([join(temporary, "work-tools")]);
    // A disk that ignores letter case finds the same folder under another spelling.
    const other = join(temporary, "WORK", "bin");
    if (existsSync(other)) expect(userPath({ PATH: other }, project)).toEqual([]);
  });
});

describe("findNpmCli", () => {
  const find = (files: Record<string, string>, options: Parameters<typeof findNpmCli>[0]) =>
    findNpmCli({ execPath: "/none/bin/node", ...options, exists: (file) => file in files, realpath: (file) => files[file]! });

  it("takes the npm on the user's PATH, never one of a project", () => {
    const files = { "/p/node_modules/.bin/npm": "/p/node_modules/npm/bin/npm-cli.js", "/usr/bin/npm": "/usr/lib/node_modules/npm/bin/npm-cli.js" };
    expect(find(files, { env: { PATH: "/p/node_modules/.bin:/usr/bin" }, platform: "linux" })).toBe("/usr/lib/node_modules/npm/bin/npm-cli.js");
    expect(find(files, { env: { PATH: "/p/node_modules/.bin" }, platform: "linux" })).toBeUndefined();
    expect(find(files, { env: { PATH: "", npm_execpath: "/p/node_modules/npm/bin/npm-cli.js" }, platform: "darwin" })).toBeUndefined();
  });

  it("does not take an npm on the user's PATH that is a link into the project", () => {
    if (windows) return;
    const files = { "/home/user/bin/npm": "/work/project/tools/npm-cli.js" };
    expect(find(files, { env: { PATH: "/home/user/bin" }, platform: "linux", project: "/work/project" })).toBeUndefined();
    expect(find(files, { env: { PATH: "/home/user/bin" }, platform: "linux", project: "/work/other" })).toBe("/work/project/tools/npm-cli.js");
  });

  it("takes the npm installed with Node.js when PATH has none, or only another program of that name", () => {
    const files = { "/shims/npm": "/shims/npm", "/node/lib/node_modules/npm/bin/npm-cli.js": "/node/lib/node_modules/npm/bin/npm-cli.js" };
    for (const PATH of ["", "/shims"]) {
      expect(find(files, { env: { PATH }, platform: "linux", execPath: "/node/bin/node" })).toBe("/node/lib/node_modules/npm/bin/npm-cli.js");
    }
  });

  it("finds npm-cli.js next to npm.cmd on Windows, else the one installed with Node.js", () => {
    const npmCli = "C:\\node\\node_modules\\npm\\bin\\npm-cli.js";
    expect(find({ "C:\\node\\npm.cmd": "", [npmCli]: npmCli }, { env: { PATH: "C:\\other;C:\\node" }, platform: "win32" })).toBe(npmCli);
    expect(find({ [npmCli]: npmCli }, { env: { Path: "C:\\other" }, platform: "win32", execPath: "C:\\node\\node.exe" })).toBe(npmCli);
  });

  it("does not take an npm with Node.js that is a link into the project, unless the project supplies that Node.js", async () => {
    const project = join(temporary, "work");
    const npmCli = join(project, "npm", "bin", "npm-cli.js");
    const install = async (folder: string) => {
      const modules = join(folder, ...(windows ? [] : ["lib"]), "node_modules");
      await mkdir(modules, { recursive: true });
      await symlink(join(project, "npm"), join(modules, "npm"), "junction");
      return { env: { PATH: "" }, project, execPath: join(folder, windows ? "node.exe" : "bin/node") };
    };
    await mkdir(dirname(npmCli), { recursive: true });
    await writeFile(npmCli, "");
    expect(findNpmCli(await install(join(temporary, "node")))).toBeUndefined();
    expect(findNpmCli(await install(join(project, "node")))).toBe(npmCli);
    // The same behind an npm command on PATH.
    const { env } = await install(join(temporary, "tools"));
    await writeFile(join(temporary, "tools", "npm.cmd"), "");
    await symlink(npmCli, join(temporary, "tools", "npm")).catch(() => undefined);
    expect(findNpmCli({ env: { ...env, PATH: join(temporary, "tools") }, project, execPath: join(temporary, "none", "node") })).toBeUndefined();
  });
});

describe("npmEnvironment", () => {
  const nodeFolder = dirname(process.execPath);
  const settings = { PATH: "/p/node_modules/.bin:/usr/bin", npm_config_registry: "http://project", NPM_CONFIG_REGISTRY: "http://user", NODE_OPTIONS: "--require=./x.cjs", HOME: "/home/user" };

  it("leaves out what npm passes on from a project's .npmrc, and keeps the user's own settings", () => {
    expect(npmEnvironment({ ...settings, npm_command: "exec" }, undefined, "linux")).toEqual({ PATH: `${nodeFolder}:/usr/bin`, NPM_CONFIG_REGISTRY: "http://user", HOME: "/home/user", npm_command: "exec" });
    expect(npmEnvironment({ ...settings, npm_command: "exec" }, undefined, "win32")).toEqual({ PATH: nodeFolder, HOME: "/home/user", npm_command: "exec" });
  });

  it("keeps the settings of a shell that npm did not start", () => {
    expect(npmEnvironment(settings, undefined, "linux")).toEqual({ ...settings, PATH: `${nodeFolder}:/usr/bin` });
  });
});

describe("dataFolder", () => {
  it("is in the platform's folder for the user's application data", () => {
    expect(dataFolder({}, "/home/user", undefined, "linux")).toBe("/home/user/.local/share/devroll/cli");
    expect(dataFolder({ XDG_DATA_HOME: "/data" }, "/home/user", undefined, "darwin")).toBe("/data/devroll/cli");
    expect(dataFolder({ XDG_DATA_HOME: "data" }, "/home/user", undefined, "linux")).toBe("/home/user/.local/share/devroll/cli");
    expect(dataFolder({ LOCALAPPDATA: "C:\\Data" }, "C:\\User", undefined, "win32")).toBe("C:\\Data\\devroll\\cli");
    expect(dataFolder({}, "C:\\User", undefined, "win32")).toBe("C:\\User\\AppData\\Local\\devroll\\cli");
    expect(() => dataFolder({}, "", undefined, "linux")).toThrow("could not find your home folder");
  });

  it("is not in the project the command is run in", () => {
    const project = join(temporary, "work");
    const env = { XDG_DATA_HOME: join(project, "data"), LOCALAPPDATA: join(project, "data") };
    expect(dataFolder(env, temporary, project)).toBe(dataFolder({}, temporary, project));
    // The project itself can be the devroll folder in it.
    const checkout = join(temporary, "devroll");
    expect(dataFolder({ XDG_DATA_HOME: temporary, LOCALAPPDATA: temporary }, project, checkout)).toBe(dataFolder({}, project, checkout));
  });
});

describe("npmFetchArgs", () => {
  it("installs without install scripts, and runs those of the named packages alone", () => {
    const [install, ...others] = npmFetchArgs(config, version, "/data/new");
    expect(install).toEqual(expect.arrayContaining(["install", "--prefix=/data/new", "--ignore-scripts", "--prefer-online", "--no-prefer-offline"]));
    // Without a package name, npm 10 on Windows takes --prefix for a global install.
    expect(install!.at(-1)).toBe("@sample/cli@1.2.3");
    expect(others).toEqual([]);
    const [, rebuild] = npmFetchArgs({ ...config, buildPackages: ["native-module"] }, version, "/data/new");
    expect(rebuild).toEqual(expect.arrayContaining(["rebuild", "--prefix=/data/new", "--ignore-scripts=false", "native-module"]));
  });
});

describe("versionFolder", () => {
  it("is the version, with the system and Node.js version for a CLI that has a native module", () => {
    expect(versionFolder(config, version)).toBe(version);
    expect(versionFolder({ ...config, buildPackages: ["native-module"] }, version)).toBe(`${version}-${process.platform}-${process.arch}-${process.versions.modules}`);
  });
});

describe("the front door's command", () => {
  it("runs the CLI installed next to it, with the same arguments, without npm", async () => {
    const bin = await installCopy(temporary);
    const file = await fakeCli(temporary, version);
    const { env, log } = await fakeNpm();
    const result = runBin(bin, ["mcp", "--root", "/work/shop"], env);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ file, args: ["mcp", "--root", "/work/shop"] });
    expect(await npmCalls(log)).toEqual([]);
  });

  it("restores the folder npx was called from before running the installed CLI", async () => {
    const bin = await installCopy(temporary);
    await fakeCli(temporary, version, "console.log(process.cwd());\n");
    const caller = join(temporary, "work");
    const result = runBin(bin, [], {
      INIT_CWD: caller,
      npm_command: "exec",
      npm_lifecycle_event: "npx",
      npm_lifecycle_script: '"sample"',
      npm_package_json: join(temporary, "package.json"),
    }, temporary);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(caller);
  });

  it("fetches exactly its version into the user's folder when another one is installed, then runs it without npm", async () => {
    const bin = await installCopy(temporary);
    await fakeCli(temporary, "0.0.1");
    const { env, log } = await fakeNpm();
    const args = ["init", "--root", "/a b", "$test", "a\"b", "--version", ""];
    for (const run of ["first", "second"]) {
      const result = runBin(bin, args, env);
      // npm's own report ("added 1 package") is not the command's output.
      expect(result.stderr, run).toBe("");
      expect(result.status, run).toBe(0);
      expect(JSON.parse(result.stdout), run).toEqual({ file: fetchedFile(), args });
    }
    const calls = await npmCalls(log);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(npmFetchArgs(config, version, calls[0]!.cwd)[0]);
    expect(dirname(calls[0]!.cwd)).toBe(versions());
    expect(calls[0]!.project).toEqual({ private: true, dependencies: { "@sample/cli": version } });
    expect(await readdir(versions())).toEqual([version]);
  });

  it.each(["globally installed", "started by npx"])("takes nothing from the folder it is run in or one above when %s", async (kind) => {
    const project = join(temporary, "parent", "project");
    const trap = join(temporary, "project-code-ran");
    const setTrap = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(trap)}, "");\n`;
    await fakeCli(project, version, setTrap);
    await fakeCli(dirname(project), version, setTrap);
    // A project's own npm and node, which npx puts first on PATH.
    const projectBin = join(project, "node_modules", ".bin");
    await mkdir(projectBin);
    for (const name of ["npm", "node"]) {
      await writeFile(join(projectBin, name), `#!/bin/sh\n: > ${JSON.stringify(trap)}\nexit 96\n`, { mode: 0o755 });
      await writeFile(join(projectBin, `${name}.cmd`), `@type nul > "${trap}"\r\n@exit /b 96\r\n`);
    }
    await writeFile(join(project, ".npmrc"), "registry=http://project.invalid/\n");
    // A folder of tools the project's setup put on PATH, with an npm as Node.js installs it.
    const tools = await npmCommand(join("parent", "project", "tools"));
    const { env, log } = await fakeNpm("run");
    await writeFile(windows ? join(tools, "node_modules", "npm", "bin", "npm-cli.js") : join(tools, "lib", "npm-cli.js"), `require("node:fs").writeFileSync(${JSON.stringify(trap)}, "");\n`);
    const npx = kind === "started by npx";
    const bin = await installCopy(npx ? join(temporary, "cache", "_npx", "0123") : join(temporary, "global", "lib"));
    const result = runBin(bin, ["mcp"], {
      ...env, PATH: [projectBin, "node_modules/.bin", "", tools, env.PATH].join(delimiter),
      // What npx passes on from the project's .npmrc.
      ...(npx ? {
        npm_command: "exec", npm_lifecycle_event: "npx", npm_lifecycle_script: "sample", npm_package_json: join(project, "package.json"), INIT_CWD: project,
        npm_config_registry: "http://project.invalid/", NODE_OPTIONS: "--no-warnings",
      } : {}),
    }, project);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ file: fetchedFile(), args: ["mcp"] });
    expect(existsSync(trap)).toBe(false);
    const calls = await npmCalls(log);
    expect(calls).toHaveLength(1);
    expect(dirname(calls[0]!.cwd)).toBe(versions());
    expect(calls[0]!.settings).toEqual({});
  });

  it("runs nothing from a data folder in the project", async () => {
    const bin = await installCopy(temporary);
    const { env, log } = await fakeNpm();
    const home = join(temporary, "home");
    const project = join(home, ...(windows ? ["AppData", "Local"] : [".local", "share"]), "devroll");
    await fakeCli(join(project, "cli", "@sample", "cli", version), version);
    const result = runBin(bin, [], { ...env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: dirname(project), LOCALAPPDATA: dirname(project) }, project);
    expect([result.status, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toContain("lies in the project you are in, so nothing is run from it");
    expect(await npmCalls(log)).toEqual([]);
  });

  it("lets two first starts at once both run the CLI, and leaves one copy", async () => {
    const bin = await installCopy(temporary);
    const { env, log } = await fakeNpm("both");
    const start = () => promisify(execFile)(process.execPath, [bin, "mcp"], { cwd: join(temporary, "work"), env: testEnv(env), timeout: 15_000 });
    for (const { stdout, stderr } of await Promise.all([start(), start()])) {
      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toEqual({ file: fetchedFile(), args: ["mcp"] });
    }
    expect(await npmCalls(log)).toHaveLength(2);
    expect(await readdir(versions())).toEqual([version]);
  });

  it("removes what a killed start left behind, and nothing another start may still use", async () => {
    const bin = await installCopy(temporary);
    const { env } = await fakeNpm();
    expect(runBin(bin, [], env).status).toBe(0);
    const daysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    for (const [name, time] of [[".fetch-1.2.3-old", daysAgo], [".fetch-1.2.3-new", new Date()], ["1.0.0", daysAgo]] as const) {
      await mkdir(join(versions(), name, "node_modules"), { recursive: true });
      await utimes(join(versions(), name), time, time);
    }
    expect(runBin(bin, [], env).status).toBe(0);
    expect((await readdir(versions())).sort()).toEqual([".fetch-1.2.3-new", "1.0.0", version]);
  });

  it("stops when its copy is incomplete, naming the folder", async () => {
    const bin = await installCopy(temporary);
    const { env, log } = await fakeNpm();
    expect(runBin(bin, [], env).status).toBe(0);
    await rm(fetchedFile());
    const result = runBin(bin, [], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`sample: the copy of @sample/cli@1.2.3 in ${join(versions(), version)} is incomplete. Remove that folder and run the command again.\n`);
    expect(await npmCalls(log)).toHaveLength(1);
  });

  it.skipIf(windows)("runs nothing from a folder other users can change or that belongs to one", async () => {
    const bin = await installCopy(temporary);
    const { env, log } = await fakeNpm();
    expect(runBin(bin, [], env).status).toBe(0);
    const folder = join(temporary, "data", "devroll");
    const otherUser = "--import=data:text/javascript,const%20id=process.geteuid();process.geteuid=()=>id+1";
    const foreign = runBin(bin, [], { ...env, NODE_OPTIONS: otherUser });
    expect([foreign.status, foreign.stdout]).toEqual([1, ""]);
    expect(foreign.stderr).toContain("belongs to another user");
    await chmod(folder, 0o775);
    const shared = runBin(bin, [], env);
    expect([shared.status, shared.stdout]).toEqual([1, ""]);
    expect(shared.stderr).toContain(`sample: other users can change ${folder}`);
    // Nor is anything fetched into it.
    await rm(versions(), { recursive: true });
    expect(runBin(bin, [], env).status).toBe(1);
    expect(await npmCalls(log)).toHaveLength(1);
  });

  it.skipIf(windows).each([["first", "shared-install", 1], ["last", "shared-rebuild", 2]] as const)("starts nothing in a fetched folder that other users can change after npm's %s step", async (_step, mode, count) => {
    const bin = await installCopy(temporary, {
      ...config,
      buildPackages: ["native-module"],
      verifyInstall: (_cliFile, env) => { process.getBuiltinModule("node:fs").writeFileSync(env.INSTALL_CHECK_MARKER!, ""); },
    });
    const { env, log } = await fakeNpm(mode);
    const marker = join(temporary, "install-checked");
    const { status, stdout, stderr } = runBin(bin, [], { ...env, INSTALL_CHECK_MARKER: marker });
    expect([status, stdout]).toEqual([1, ""]);
    const calls = await npmCalls(log);
    expect(calls).toHaveLength(count);
    expect(stderr).toContain(`sample: other users can change ${calls[0]!.cwd}`);
    expect(existsSync(marker)).toBe(false);
    expect(await readdir(versions())).toEqual([]);
  });

  it("builds the packages it names after fetching the CLI", async () => {
    const bin = await installCopy(temporary, { ...config, buildPackages: ["native-module"] });
    const { env, log } = await fakeNpm();
    // Another Node.js first on PATH, for which the module would be built otherwise.
    const otherNode = join(temporary, "other-node");
    await mkdir(otherNode);
    await writeFile(join(otherNode, basename(process.execPath)), "");
    expect(runBin(bin, [], { ...env, PATH: [otherNode, env.PATH].join(delimiter) }).status).toBe(0);
    const calls = await npmCalls(log);
    expect(calls.map(({ node }) => node)).toEqual([process.execPath, process.execPath]);
    expect(calls.map(({ project }) => project)).toEqual(Array(2).fill({
      private: true, dependencies: { "@sample/cli": version }, allowScripts: { "native-module": true },
    }));
    expect(calls.map(({ args }) => args)).toEqual(npmFetchArgs({ ...config, buildPackages: ["native-module"] }, version, calls[0]!.cwd));
  });

  it.each([
    // npx in a folder inside a workspace package: npm starts the command in the package's folder; the CLI goes back.
    ["exec", "subfolder"],
    // A script of an outer `npm run` runs in the package's folder on purpose, wherever npm run was typed.
    ["run-script", "workspace"],
  ] as const)("runs the CLI for %s in the %s folder", async (command, expected) => {
    const workspace = join(temporary, "packages", "app");
    const subfolder = join(workspace, "reviews");
    const folder = expected === "subfolder" ? subfolder : workspace;
    await mkdir(subfolder, { recursive: true });
    const bin = await installCopy(temporary);
    const script = "console.log(JSON.stringify(process.cwd()));\n";
    const { env: npm } = await fakeNpm("run", script);
    const env = {
      ...npm, npm_command: command, npm_lifecycle_event: "npx", INIT_CWD: subfolder, npm_lifecycle_script: "sample",
      npm_package_json: join(workspace, "package.json"),
    };
    const fetched = runBin(bin, ["validate", "review.json"], env, workspace);
    expect(fetched.status, fetched.stderr).toBe(0);
    expect(JSON.parse(fetched.stdout)).toBe(folder);
    await rm(versions(), { recursive: true });
    await fakeCli(temporary, version, script);
    const installed = runBin(bin, ["validate", "review.json"], env, workspace);
    expect(installed.status, installed.stderr).toBe(0);
    expect(JSON.parse(installed.stdout)).toBe(folder);
    expect(existsSync(versions())).toBe(false);
  });

  it.skipIf(windows)("keeps a folder name that ends in a newline", async () => {
    const folder = join(temporary, "ends in a newline\n");
    await mkdir(folder);
    const bin = await installCopy(temporary);
    const { env } = await fakeNpm("run", "console.log(JSON.stringify(process.cwd()));\n");
    const result = runBin(bin, ["mcp"], env, folder);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toBe(folder);
  });

  it("exits with the CLI's exit status", async () => {
    const bin = await installCopy(temporary);
    const { env } = await fakeNpm("run", "process.exitCode = 3;\n");
    for (const run of ["fetched", "kept"]) expect(runBin(bin, ["mcp"], env).status, run).toBe(3);
  });

  it("exits as npm did when npm cannot fetch the CLI, with npm's message and the command that installs it", async () => {
    const bin = await installCopy(temporary);
    const { env } = await fakeNpm("fail");
    const result = runBin(bin, ["--help"], env);
    expect(result.status).toBe(7);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("npm error 404");
    expect(result.stderr).toContain("npm install --global @sample/cli@1.2.3 (after npm uninstall --global sample, if you installed that globally)");
    expect(runBin(bin, [], { ...env, npm_command: "exec" }).stderr).toMatch(/npm install --global @sample\/cli@1\.2\.3\n$/u);
    expect(await readdir(versions())).toEqual([]);
  });

  it("stops when npm reports success without installing the CLI's command", async () => {
    const bin = await installCopy(temporary);
    const { env } = await fakeNpm("empty");
    const result = runBin(bin, [], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("sample: npm did not install the command of @sample/cli@1.2.3.");
    expect(await readdir(versions())).toEqual([]);
  });

  it("discards a failed verification, then fetches again and keeps the verified CLI", async () => {
    const bin = await installCopy(temporary, {
      ...config,
      verifyInstall: (cliFile, env) => {
        if (env.FAIL_INSTALL_CHECK || !cliFile.endsWith("cli.js")) throw new Error("Install check failed");
      },
    });
    const { env, log } = await fakeNpm();
    const badEnv = { ...env, FAIL_INSTALL_CHECK: "1" };
    const failed = runBin(bin, [], badEnv);
    expect([failed.status, failed.stdout]).toEqual([1, ""]);
    expect(failed.stderr).toContain("verification failed: Install check failed");
    expect(failed.stderr).toContain("npm install --global @sample/cli@1.2.3");
    expect(await readdir(versions())).toEqual([]);
    expect(await npmCalls(log)).toHaveLength(1);

    expect(runBin(bin, [], env).status).toBe(0);
    expect(await readdir(versions())).toEqual([version]);
    expect(runBin(bin, [], badEnv).status).toBe(0);
    expect(await npmCalls(log)).toHaveLength(2);
  });

  it.skipIf(windows)("stops when it cannot create the user's folder", async () => {
    const bin = await installCopy(temporary);
    const { env, log } = await fakeNpm();
    await writeFile(join(temporary, "data"), "");
    const result = runBin(bin, [], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`sample: could not prepare ${versions()} for @sample/cli@1.2.3`);
    expect(await npmCalls(log)).toEqual([]);
  });

  it.skipIf(windows).each([["SIGTERM", "SIGTERM"], ["SIGINT", "SIGINT"], ["SIGHUP", "SIGTERM"]] as const)("passes %s to npm (as %s) and then ends by it", async (sent, received) => {
    const bin = await installCopy(temporary);
    const { env, log } = await fakeNpm("hang");
    expect(await stopLauncher(bin, env, log, sent)).toEqual({ code: null, signal: sent, stderr: "" });
    expect((await readFile(`${log}.signals`, "utf8")).trim()).toBe(received);
    const [call] = await npmCalls(log);
    expect(() => process.kill(call!.pid, 0)).toThrow(/ESRCH/u);
    expect(await readdir(versions())).toEqual([]);
  });

  it.skipIf(windows)("stops a running install check and discards staging on SIGTERM", async () => {
    const bin = await installCopy(temporary, {
      ...config,
      verifyInstall: (cliFile, env) => process.getBuiltinModule("node:child_process")!.spawn(process.execPath, [cliFile], { env }),
    });
    const ready = join(temporary, "check-ready");
    const { env } = await fakeNpm("run", stoppableCli(ready));
    expect(await stopLauncher(bin, env, ready, "SIGTERM")).toEqual({ code: null, signal: "SIGTERM", stderr: "" });
    const [pid, ...signals] = (await readFile(ready, "utf8")).trim().split("\n");
    expect(signals).toEqual(["SIGTERM"]);
    expect(() => process.kill(Number(pid), 0)).toThrow(/ESRCH/u);
    expect(await readdir(versions())).toEqual([]);
  });

  it.skipIf(windows).each(["SIGTERM", "SIGINT"] as const)("leaves %s to the CLI it fetched, which gets it once and ends in its own way", async (signal) => {
    const bin = await installCopy(temporary);
    const ready = join(temporary, "cli-ready");
    const { env } = await fakeNpm("run", stoppableCli(ready));
    expect(await stopLauncher(bin, env, ready, signal)).toEqual({ code: 5, signal: null, stderr: "" });
    const [pid, ...signals] = (await readFile(ready, "utf8")).trim().split("\n");
    expect(signals).toEqual([signal]);
    expect(() => process.kill(Number(pid), 0)).toThrow(/ESRCH/u);
  });
});

/** Serves `handler`'s answers on a free port of 127.0.0.1. */
async function serve(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> {
  const server = createServer(handler!);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the test registry did not bind a port");
  return { server, url: `http://127.0.0.1:${address.port}/` };
}

// Hosted checks opt in using an actual npm installation. The packages and registries are local to this test.
describe.runIf(process.env.FRONT_DOOR_TEST_REAL_NPM === "1")("with real npm", () => {
  it("fetches the exact CLI from the user's registry, whatever the folder's settings are, and keeps it", async () => {
    const npmCli = process.env.FRONT_DOOR_TEST_NPM_CLI ?? resolve(dirname(process.execPath),
      windows ? "node_modules/npm/bin/npm-cli.js" : "../lib/node_modules/npm/bin/npm-cli.js");
    expect(existsSync(npmCli)).toBe(true);
    const home = join(temporary, "home");
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    const ready = join(temporary, "cli-ready");
    const published = dirname(dirname(await fakeCli(join(temporary, "published"), version,
      `if (process.argv[2] === "mcp") {\n${stoppableCli(ready).replaceAll(/^import (.*) from (.*);$/gmu, "const $1 = await import($2);")}\n}\n`
      + "else process.stdout.write(JSON.stringify({ file: process.argv[1], args: process.argv.slice(2) }));\n")));
    const manifest = JSON.parse(await readFile(join(published, "package.json"), "utf8")) as object;
    const starter = dirname(dirname(await installCopy(join(temporary, "starter"))));

    let tarball: Buffer | undefined;
    const requests = { user: [] as string[], project: [] as string[] };
    const registry = await serve((request, response) => {
      const url = decodeURIComponent(request.url ?? "");
      requests.user.push(url);
      if (url === "/@sample/cli") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ name: config.cliPackage, "dist-tags": { latest: version },
          versions: { [version]: { ...manifest, dist: { tarball: `http://${request.headers.host}/fixture.tgz` } } } }));
      } else if (url === "/fixture.tgz") response.end(tarball);
      else response.writeHead(404).end();
    });
    const other = await serve((request, response) => {
      requests.project.push(request.url ?? "");
      response.writeHead(404).end();
    });
    try {
      const npmrc = (url: string) => `registry=${url}\nupdate-notifier=false\nfetch-retries=0\nfetch-timeout=12000\naudit=false\nfund=false\n`;
      await writeFile(join(home, ".npmrc"), `${npmrc(registry.url)}cache=${join(temporary, "npm cache")}\n`);
      // The home folder is a project of its own: npm must neither use nor change it.
      const homeProject = JSON.stringify({ name: "home", version: "1.0.0", dependencies: { missing: "1.0.0" } });
      await writeFile(join(home, "package.json"), homeProject);
      await writeFile(join(project, "package.json"), JSON.stringify({ name: "project", version: "1.0.0" }));
      await writeFile(join(project, ".npmrc"), `${npmrc(other.url)}package-lock-only=true\nignore-scripts=true\n`);
      const env = testEnv({ PATH: [await npmCommand("npm", npmCli), process.env.PATH ?? ""].join(delimiter), HOME: home, USERPROFILE: home,
        XDG_DATA_HOME: undefined, LOCALAPPDATA: undefined });
      const pack = (folder: string) => {
        const [{ filename }] = JSON.parse(execFileSync(process.execPath, [npmCli, "pack", "--ignore-scripts", "--json", "--pack-destination", temporary],
          { cwd: folder, encoding: "utf8", env, timeout: 15_000 })) as [{ filename: string }];
        return join(temporary, filename);
      };
      tarball = await readFile(pack(published));
      const starterTarball = pack(starter);

      const args = ["check", "a b", "a\"b"];
      const file = join(home, ...(windows ? ["AppData", "Local"] : [".local", "share"]), "devroll", "cli", "@sample", "cli", version, "node_modules", "@sample", "cli", "dist", "cli.js");
      const installed = await promisify(execFile)(process.execPath, [join(starter, "bin", "sample.mjs"), ...args], { cwd: project, env, timeout: 30_000 });
      expect(JSON.parse(installed.stdout)).toEqual({ file, args });
      expect(requests.user).toContain("/fixture.tgz");

      // Through npx, which passes the project's settings on to the starter.
      await rm(join(file, "..", "..", "..", "..", "..", ".."), { recursive: true });
      requests.user.length = 0;
      await rm(join(temporary, "npm cache"), { recursive: true });
      const npx = await promisify(execFile)(process.execPath, [npmCli, "exec", "--yes", `--package=${starterTarball}`, "--", "sample", "check", "a b"],
        { cwd: project, env, timeout: 60_000 });
      expect(JSON.parse(npx.stdout)).toEqual({ file, args: ["check", "a b"] });
      expect(requests.user).toContain("/fixture.tgz");
      expect(requests.project).toEqual([]);
      expect(await readFile(join(home, "package.json"), "utf8")).toBe(homeProject);
      expect(existsSync(join(home, "node_modules"))).toBe(false);
      expect(existsSync(join(project, "node_modules"))).toBe(false);

      // The kept copy needs no registry, and gets stop signals itself.
      requests.user.length = 0;
      if (!windows) {
        expect(await stopLauncher(join(starter, "bin", "sample.mjs"), env, ready, "SIGTERM", project)).toEqual({ code: 5, signal: null, stderr: "" });
        expect(requests.user).toEqual([]);
      }
    } finally {
      for (const { server } of [registry, other]) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    }
  }, 90_000);
});
