import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { binFile as binFileOf, callerFolder, findNpmCli, installedCli as installedCliOf, npmResolveArgs, type LauncherConfig, type Manifest } from "./index.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** A front door's command, set up as each front door sets up its own (whose tests check their constants). */
const config: LauncherConfig = { cliPackage: "@sample/cli", cliBin: "sample", launchedEnv: "SAMPLE_LAUNCHER_VERSION", cwdEnv: "SAMPLE_LAUNCHER_CWD" };
/** The stand-in front door's version, which is the CLI version its command runs. */
const version = "1.2.3";
const binFile = (dir: string, manifest: Manifest) => binFileOf(config, dir, manifest);
const installedCli = (cliVersion: string, from: string | URL) => installedCliOf(config, cliVersion, from);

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
 * A stand-in front door at `version`, installed in `<folder>/node_modules/sample`: its command runs this package's built
 * launcher (bundled for this run) with `config`, as the iterbar and diffpanel commands run theirs.
 */
async function installCopy(folder: string): Promise<string> {
  const target = join(folder, "node_modules", "sample");
  await mkdir(join(target, "bin"), { recursive: true });
  await writeFile(join(target, "package.json"), JSON.stringify({ name: "sample", version, type: "module", bin: { sample: "./bin/sample.mjs" } }));
  await writeFile(join(target, "bin", "sample.mjs"), `import { createLauncher } from ${JSON.stringify(launcherUrl)};\n`
    + `await createLauncher(${JSON.stringify(config)}).run(new URL("../package.json", import.meta.url));\n`);
  return join(target, "bin", "sample.mjs");
}

/**
 * A stand-in npm, a fixed script set up by its environment: it logs every call's arguments, folder, pid, launcher
 * marker and launcher folder to FAKE_NPM_LOG. `exec` prints the PATH containing a stand-in npm cache's bin folder,
 * and `ls` prints the installed location of a nested copy, if any. In "fail" mode it fails as npm does when it cannot fetch,
 * and with "hang" it records the stop signal it gets (after setting its handlers, before logging its call).
 */
const FAKE_NPM = `const fs = require("node:fs");
const log = process.env.FAKE_NPM_LOG;
// npm's PATH for a command ends with the folder of the Node.js npm runs on.
const npmPath = process.env.FAKE_NPM_NO_NODE ? process.env.FAKE_NPM_PATH
  : process.env.FAKE_NPM_PATH + require("node:path").delimiter + require("node:path").dirname(process.execPath);
const mode = process.env.FAKE_NPM_MODE;
if (mode === "hang") {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      fs.appendFileSync(log + ".signals", signal + "\\n");
      process.exit(1);
    });
  }
}
fs.appendFileSync(log, JSON.stringify({
  args: process.argv.slice(2), cwd: process.cwd(), pid: process.pid,
  launched: process.env.SAMPLE_LAUNCHER_VERSION ?? null, launcherCwd: process.env.SAMPLE_LAUNCHER_CWD ?? null,
}) + "\\n");
if (mode === "fail") {
  process.stderr.write("npm error 404 Not Found\\n");
  process.exit(1);
} else if (mode === "hang") {
  setTimeout(() => process.exit(98), 2500);
} else if (process.argv[2] === "ls") {
  process.stdout.write(process.env.FAKE_NPM_LISTING ?? "{}");
} else {
  if (process.platform === "win32") {
    const lines = ["DEVROLL_NPM_ENV_BEGIN", "PATH=" + npmPath, "npm_config_local_prefix=" + (process.env.FAKE_NPM_PREFIX ?? ""), process.cwd(), "DEVROLL_NPM_ENV_END", ""];
    process.stdout.write(Buffer.from(lines.join("\\r\\n"), "utf16le"));
  } else {
    process.stdout.write(["DEVROLL_NPM_ENV_BEGIN", npmPath, "", process.env.FAKE_NPM_PREFIX ?? "", process.cwd() + "\\n", "DEVROLL_NPM_ENV_END"].join("\\0"));
    // Output after the report (a preload's, say) is not part of it.
    process.stdout.write("written later\\n");
  }
}
`;

/** Sets the stand-in npm up; `env` is what a command needs to use it. */
async function fakeNpm(mode: "run" | "fail" | "hang" = "run"): Promise<{ env: NodeJS.ProcessEnv; log: string }> {
  const npmDir = join(temporary, "npm", "bin");
  await mkdir(npmDir, { recursive: true });
  const log = join(temporary, "npm-args.json");
  const npmCli = join(npmDir, "npm-cli.js");
  await writeFile(npmCli, FAKE_NPM);
  await writeFile(join(npmDir, "package.json"), JSON.stringify({ type: "commonjs" }));
  return { env: {
    npm_execpath: npmCli, FAKE_NPM_LOG: log, FAKE_NPM_MODE: mode,
    FAKE_NPM_PATH: join(temporary, "npm-cache with spaces", "node_modules", ".bin"),
  }, log };
}

/**
 * The environment of a command run in a test: without NODE_PATH, which pnpm's command shims set to its store's shared
 * node_modules (where workspace packages are linked), so only what a test installs is found.
 */
function testEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Windows ignores the case of names and a child gets the first in sorted order, so a parent's NPM_COMMAND would win
  // over the test's npm_command: drop every inherited name an override names in any case.
  const overrides = new Set(Object.keys(env).map((name) => name.toUpperCase()));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !overrides.has(name.toUpperCase())));
  const result = { ...inherited, ...env };
  delete result.NODE_PATH;
  return result;
}

/** The fake npm's calls, in order. */
type NpmCall = { args: string[]; cwd: string; pid: number; launched: string | null; launcherCwd: string | null };

async function npmCalls(log: string): Promise<NpmCall[]> {
  return (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as NpmCall);
}

/** Runs a command in `cwd`, by default the test's own folder, so no workspace package is the caller's. */
function runBin(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string = temporary) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: testEnv(env), cwd, timeout: 4000 });
}

async function stopLauncher(bin: string, env: NodeJS.ProcessEnv, ready: string, signal: NodeJS.Signals, readyTimeout = 1500) {
  const launcher = spawn(process.execPath, [bin, "mcp"], { cwd: temporary, env: testEnv(env), stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  launcher.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const ended = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => launcher.once("close", (code, endedBy) => resolve([code, endedBy])));
  try {
    const deadline = Date.now() + readyTimeout;
    while (!existsSync(ready) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(ready)).toBe(true);
    expect(launcher.kill(signal)).toBe(true);
    expect(await ended).toEqual([null, signal]);
    expect(stderr).toBe("");
  } finally {
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill();
    await ended;
  }
}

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

describe("installedCli", () => {
  it("finds the CLI installed next to the package at the same version only", async () => {
    const file = await fakeCli(temporary, version);
    const from = pathToFileURL(join(temporary, "node_modules", "sample", "package.json"));
    expect(installedCli(version, from)).toBe(file);
    expect(installedCli("9.9.9", from)).toBeUndefined();
  });

  it("ignores an installed copy whose command file is missing", async () => {
    const file = await fakeCli(temporary, version);
    await rm(file);
    expect(installedCli(version, pathToFileURL(join(temporary, "node_modules", "sample", "package.json")))).toBeUndefined();
  });

  it("returns undefined when no CLI is installed", () => {
    // In a child process without NODE_PATH (see testEnv), so the workspace's own CLI is not found.
    const script = `const { installedCli } = await import(${JSON.stringify(launcherUrl)});`
      + `process.stdout.write(String(installedCli(${JSON.stringify(config)}, ${JSON.stringify(version)}, ${JSON.stringify(pathToFileURL(join(temporary, "node_modules", "sample", "package.json")).href)})));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8", env: testEnv({}) });
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("undefined");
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

describe("findNpmCli", () => {
  it("prefers the npm that started the command", () => {
    const exists = (file: string) => file === "/npm/bin/npm-cli.js";
    expect(findNpmCli({ env: { npm_execpath: "/npm/bin/npx-cli.js" }, platform: "linux", exists })).toBe("/npm/bin/npm-cli.js");
    expect(findNpmCli({ env: { npm_execpath: "/pnpm/bin/pnpm.cjs" }, platform: "linux", exists })).toBeUndefined();
    expect(findNpmCli({ env: {}, platform: "darwin", exists })).toBeUndefined();
  });

  it("finds npm-cli.js next to npm.cmd on Windows, else the one installed with Node.js", () => {
    const present = new Set(["C:\\node\\npm.cmd", "C:\\node\\node_modules\\npm\\bin\\npm-cli.js"]);
    expect(findNpmCli({ env: { PATH: "C:\\other;C:\\node" }, platform: "win32", exists: (file) => present.has(file) })).toBe("C:\\node\\node_modules\\npm\\bin\\npm-cli.js");
    expect(findNpmCli({ env: { Path: "C:\\other" }, platform: "win32", execPath: "C:\\node\\node.exe", exists: (file) => file === "C:\\node\\node_modules\\npm\\bin\\npm-cli.js" }))
      .toBe("C:\\node\\node_modules\\npm\\bin\\npm-cli.js");
  });
});

describe("the front door's command", () => {
  it("asks npm to resolve the exact CLI version and print the resulting PATH", () => {
    const args = npmResolveArgs(config, version);
    expect(args.slice(0, 5)).toEqual(["exec", "--yes", "--prefer-online", "--no-prefer-offline", `--package=@sample/cli@${version}`]);
    expect(args.at(-2)).toBe("--call");
    expect(args.at(-1)).toContain("DEVROLL_NPM_ENV_BEGIN");
    expect(args.at(-1)).toContain("NODE_OPTIONS");
  });

  it("runs the CLI installed next to it, with the same arguments, without npm", async () => {
    const bin = await installCopy(temporary);
    const file = await fakeCli(temporary, version);
    const result = runBin(bin, ["mcp", "--root", "/work/shop"], { npm_execpath: join(temporary, "missing", "npm-cli.js") });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ file, args: ["mcp", "--root", "/work/shop"] });
  });

  it("runs the CLI the caller's project has installed, when this package is installed elsewhere", async () => {
    const bin = await installCopy(join(temporary, "global"));
    const project = join(temporary, "project");
    const file = await fakeCli(project, version);
    const result = runBin(bin, ["mcp"], { npm_execpath: join(temporary, "missing", "npm-cli.js") }, project);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ file, args: ["mcp"] });
  });

  it("runs the CLI resolved by npm when a different version is installed", async () => {
    const bin = await installCopy(temporary);
    await fakeCli(temporary, "0.0.1");
    const { env: npmEnv, log } = await fakeNpm();
    const file = await fakeCli(join(temporary, "npm-cache with spaces"), version);
    const args = ["init", "--root", "/a b", "$test", "a\"b"];
    const result = runBin(bin, args, npmEnv);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ file, args });
    const calls = await npmCalls(log);
    expect(calls.map((call) => call.args)).toEqual([npmResolveArgs(config, version)]);
    // In the caller's folder, where the project's npm config applies as it does to npx, marked as launched.
    expect(calls[0]!.cwd).toBe(temporary);
    expect(calls[0]!.launched).toBe(version);
    // The folder the CLI goes back to, where npm starts it in an npm workspace package's own folder.
    expect(calls[0]!.launcherCwd).toBe(temporary);
  });

  it("runs an exact nested CLI when npm resolves it without adding its bin to PATH", async () => {
    const bin = await installCopy(temporary);
    const dependency = join(temporary, "node_modules", "holder");
    const file = await fakeCli(dependency, version);
    const { env, log } = await fakeNpm();
    // Run in a workspace's folder: npm lists the whole project from its root.
    const workspace = join(temporary, "packages", "app");
    await mkdir(workspace, { recursive: true });
    const result = runBin(bin, ["validate", "review.json"], {
      ...env,
      FAKE_NPM_PREFIX: temporary,
      FAKE_NPM_PATH: join(temporary, "node_modules", ".bin"),
      FAKE_NPM_LISTING: JSON.stringify({ dependencies: { holder: { dependencies: {
        "@sample/cli": { version, path: dirname(dirname(file)) },
      } } } }),
    }, workspace);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ file, args: ["validate", "review.json"] });
    expect((await npmCalls(log)).map(({ cwd }) => cwd)).toEqual([workspace, temporary]);
    expect((await npmCalls(log)).map(({ args }) => args)).toEqual([
      npmResolveArgs(config, version), ["ls", "--all", "--depth=Infinity", "--json", "--long", "--no-parseable", "--no-link",
        "--no-package-lock-only", "--include-workspace-root", "--include=prod", "--include=dev", "--include=optional", "--include=peer"],
    ]);
  });

  it("finds the exact CLI installed under an npm alias", async () => {
    const bin = await installCopy(temporary);
    const file = await fakeCli(temporary, version);
    const alias = join(temporary, "node_modules", "cli-alias");
    await rename(dirname(dirname(file)), alias);
    const { env } = await fakeNpm();
    const result = runBin(bin, ["mcp"], {
      ...env,
      FAKE_NPM_LISTING: JSON.stringify({ dependencies: { "cli-alias": { version, path: alias } } }),
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ file: join(alias, "dist", "cli.js"), args: ["mcp"] });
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
    const env = {
      npm_command: command, npm_lifecycle_event: "npx", INIT_CWD: subfolder, npm_lifecycle_script: "sample",
      npm_package_json: join(workspace, "package.json"), npm_config_local_prefix: temporary,
    };
    const script = "console.log(JSON.stringify({ cwd: process.cwd(), original: process.env.SAMPLE_LAUNCHER_CWD ?? null }));\n";
    const { env: npmEnv, log } = await fakeNpm();
    await fakeCli(join(temporary, "npm-cache with spaces"), version, script);
    const fetched = runBin(bin, ["validate", "review.json"], { ...npmEnv, ...env }, workspace);
    expect(fetched.status).toBe(0);
    // Started where npm selected (its preloads and config apply there), told the folder to go back to.
    expect(JSON.parse(fetched.stdout)).toEqual({ cwd: workspace, original: folder });
    expect((await npmCalls(log))[0]?.cwd).toBe(workspace);
    await fakeCli(temporary, version, script);
    const installed = runBin(bin, ["validate", "review.json"], env, workspace);
    expect(installed.status).toBe(0);
    expect(JSON.parse(installed.stdout)).toEqual({ cwd: folder, original: null });
  });

  it.skipIf(process.platform === "win32")("keeps a folder name that ends in a newline", async () => {
    const folder = join(temporary, "ends in a newline\n");
    await mkdir(folder);
    const bin = await installCopy(temporary);
    const { env: npmEnv, log } = await fakeNpm();
    await fakeCli(join(temporary, "npm-cache with spaces"), version, "console.log(JSON.stringify(process.cwd()));\n");
    const result = runBin(bin, ["mcp"], npmEnv, folder);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toBe(folder);
    expect((await npmCalls(log))[0]?.cwd).toBe(folder);
  });

  it.skipIf(process.platform === "win32")("starts the CLI with the node npm's PATH finds first, as its shebang would", async () => {
    const bin = await installCopy(temporary);
    const { env: npmEnv } = await fakeNpm();
    const cache = join(temporary, "npm-cache with spaces");
    await fakeCli(cache, version, "console.log(JSON.stringify(process.env.PROJECT_NODE ?? null));\n");
    // A project's own Node.js in node_modules/.bin, ahead of npm's.
    const projectNode = join(cache, "node_modules", ".bin", "node");
    await mkdir(dirname(projectNode), { recursive: true });
    await writeFile(projectNode, `#!/bin/sh\nPROJECT_NODE=1 exec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
    const result = runBin(bin, ["mcp"], npmEnv);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toBe("1");
  });

  it("starts the CLI on this Node.js when npm's PATH has none", async () => {
    const bin = await installCopy(temporary);
    const { env: npmEnv } = await fakeNpm();
    const file = await fakeCli(join(temporary, "npm-cache with spaces"), version);
    const result = runBin(bin, ["mcp"], { ...npmEnv, FAKE_NPM_NO_NODE: "1" });
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ file, args: ["mcp"] });
  });

  it("exits with the resolved CLI's exit status", async () => {
    const bin = await installCopy(temporary);
    const { env: npmEnv } = await fakeNpm();
    await fakeCli(join(temporary, "npm-cache with spaces"), version, "process.exitCode = 3;\n");
    expect(runBin(bin, ["mcp"], npmEnv).status).toBe(3);
  });

  it("exits as npm did when npm cannot fetch the CLI, with npm's message", async () => {
    const bin = await installCopy(temporary);
    const { env: npmEnv } = await fakeNpm("fail");
    const result = runBin(bin, ["--help"], npmEnv);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("npm error 404");
  });

  it("stops instead of starting npm again when npm ran it in place of the CLI", async () => {
    const bin = await installCopy(temporary);
    const { env: npmEnv, log } = await fakeNpm();
    const result = runBin(bin, ["mcp"], { ...npmEnv, SAMPLE_LAUNCHER_VERSION: version });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`sample: npm ran this command again instead of @sample/cli@${version}`);
    expect(result.stderr).toContain(`npm install --save-dev @sample/cli@${version}`);
    expect(existsSync(log)).toBe(false);
  });

  it.skipIf(process.platform === "win32").each([["SIGTERM", "SIGTERM"], ["SIGINT", "SIGINT"], ["SIGHUP", "SIGTERM"]] as const)("passes %s to npm (as %s) and then ends by it", async (sent, received) => {
    const bin = await installCopy(temporary);
    const { env: npmEnv, log } = await fakeNpm("hang");
    await stopLauncher(bin, npmEnv, log, sent);
    expect((await readFile(`${log}.signals`, "utf8")).trim()).toBe(received);
    const [call] = await npmCalls(log);
    expect(() => process.kill(call!.pid, 0)).toThrow(/ESRCH/u);
  });

  it.skipIf(process.platform === "win32")("stops a CLI resolved by npm on SIGTERM sent only to the launcher", async () => {
    const bin = await installCopy(temporary);
    const { env } = await fakeNpm();
    const ready = join(temporary, "cli-ready");
    await fakeCli(join(temporary, "npm-cache with spaces"), version, `
import { appendFileSync, writeFileSync } from "node:fs";
const ready = ${JSON.stringify(ready)};
process.on("SIGTERM", () => {
  appendFileSync(ready, "\\nSIGTERM");
  process.exit(0);
});
writeFileSync(ready, String(process.pid));
setTimeout(() => appendFileSync(ready, "\\nfinished"), 2500);
`);
    await stopLauncher(bin, env, ready, "SIGTERM");
    const [pid, outcome] = (await readFile(ready, "utf8")).split("\n");
    expect(outcome).toBe("SIGTERM");
    expect(() => process.kill(Number(pid), 0)).toThrow(/ESRCH/u);
  });

  it.skipIf(process.platform === "win32")("passes SIGINT on to the CLI when no terminal could have sent it to the CLI too", async () => {
    const bin = await installCopy(temporary);
    const { env } = await fakeNpm();
    const ready = join(temporary, "cli-ready");
    await fakeCli(join(temporary, "npm-cache with spaces"), version, `
import { appendFileSync, writeFileSync } from "node:fs";
const ready = ${JSON.stringify(ready)};
process.on("SIGINT", () => {
  appendFileSync(ready, "\\nSIGINT");
  process.exit(0);
});
writeFileSync(ready, String(process.pid));
setTimeout(() => appendFileSync(ready, "\\nfinished"), 2500);
`);
    // As a supervisor with no terminal stops it (an MCP client, say): the signal goes to the launcher alone.
    await stopLauncher(bin, env, ready, "SIGINT");
    expect((await readFile(ready, "utf8")).split("\n").slice(1)).toEqual(["SIGINT"]);
  });
});


// Hosted checks opt in using an actual npm installation. The package and registry are local to this test.
it.runIf(process.env.FRONT_DOOR_TEST_REAL_NPM === "1")("cold-fetches the exact CLI through real npm and runs its bin", async () => {
  const npmCli = process.env.FRONT_DOOR_TEST_NPM_CLI ?? resolve(dirname(process.execPath),
    process.platform === "win32" ? "node_modules/npm/bin/npm-cli.js" : "../lib/node_modules/npm/bin/npm-cli.js");
  expect(existsSync(npmCli)).toBe(true);
  const ready = join(temporary, "cli-ready.json");
  const bin = await installCopy(temporary);
  const cliFile = await fakeCli(join(temporary, "fixture"), version, `
import { writeFileSync } from "node:fs";
const ready = ${JSON.stringify(ready)};
if (process.platform !== "win32") {
  process.once("SIGTERM", () => {
    writeFileSync(ready + ".signal", "SIGTERM");
    process.exit(0);
  });
  setTimeout(() => process.exit(98), 20_000);
}
writeFileSync(ready, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }));
`);
  const packageRoot = dirname(dirname(cliFile));
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  const npmEnv = testEnv({
    npm_execpath: npmCli,
    npm_config_cache: join(temporary, "fresh npm cache"),
    npm_config_userconfig: join(temporary, "user.npmrc"),
    npm_config_globalconfig: join(temporary, "global.npmrc"),
    npm_config_fetch_retries: "0",
    npm_config_fetch_timeout: "12000",
    npm_config_audit: "false",
    npm_config_fund: "false",
  });
  const pack = execFileSync(process.execPath, [npmCli, "pack", "--ignore-scripts", "--json", "--pack-destination", temporary],
    { cwd: packageRoot, encoding: "utf8", env: npmEnv, timeout: 8000 });
  const [{ filename }] = JSON.parse(pack);
  const tarball = await readFile(join(temporary, filename));
  let downloaded = false;
  const server = createServer((request, response) => {
    if (decodeURIComponent(request.url ?? "") === "/@sample/cli") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        name: config.cliPackage,
        "dist-tags": { latest: version },
        versions: { [version]: { ...manifest, dist: { tarball: `http://${request.headers.host}/fixture.tgz` } } },
      }));
    } else if (request.url === "/fixture.tgz") {
      downloaded = true;
      response.setHeader("content-type", "application/octet-stream");
      response.end(tarball);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("npm fixture registry did not bind a port");
    const env = { ...npmEnv, npm_config_registry: `http://127.0.0.1:${address.port}` };
    if (process.platform === "win32") {
      const args = ["mcp", "a b", "a\"b"];
      await promisify(execFile)(process.execPath, [bin, ...args], { cwd: temporary, env, timeout: 20_000 });
      expect(JSON.parse(await readFile(ready, "utf8")).args).toEqual(args);
    } else {
      await stopLauncher(bin, env, ready, "SIGTERM", 15_000);
      const { pid, args } = JSON.parse(await readFile(ready, "utf8"));
      expect(args).toEqual(["mcp"]);
      expect(await readFile(ready + ".signal", "utf8")).toBe("SIGTERM");
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
    }
    expect(downloaded).toBe(true);

    const spacedNode = join(temporary, "Node executable with spaces", basename(process.execPath));
    await mkdir(dirname(spacedNode));
    if (process.platform === "win32") await copyFile(process.execPath, spacedNode);
    else await symlink(process.execPath, spacedNode);

    const monorepo = join(temporary, "production alias workspace");
    const aliasProject = join(monorepo, "packages", "app");
    const caller = join(aliasProject, "src");
    await mkdir(caller, { recursive: true });
    await writeFile(join(monorepo, "package.json"), JSON.stringify({ name: "alias-repo", private: true, workspaces: ["packages/*"] }));
    const exactFile = await fakeCli(aliasProject, version, `
const initialCwd = process.cwd();
process.chdir(process.env.SAMPLE_LAUNCHER_CWD);
console.log(JSON.stringify({
  file: process.argv[1], args: process.argv.slice(2), preload: process.env.SAMPLE_PRELOAD, initialCwd, cwd: process.cwd(),
}));
`);
    const alias = join(aliasProject, "node_modules", "cli-alias");
    await rename(dirname(dirname(exactFile)), alias);
    const rootModules = join(monorepo, "node_modules");
    await mkdir(rootModules);
    await symlink(aliasProject, join(rootModules, "alias-project"), "junction");
    await writeFile(join(aliasProject, "package.json"), JSON.stringify({ name: "alias-project", private: true,
      devDependencies: { "cli-alias": `npm:@sample/cli@${version}` } }));
    const preload = join(aliasProject, "npm-preload.cjs");
    const trace = join(aliasProject, "preload.txt");
    await writeFile(preload, `
require("node:fs").appendFileSync(${JSON.stringify(trace)}, ${JSON.stringify("loaded\n")});
process.env.SAMPLE_PRELOAD = "loaded";
delete process.env.NODE_OPTIONS;
process.chdir("bootstrap");
process.on("exit", () => console.log("preload exit"));
`);
    const bootstrap = join(aliasProject, "bootstrap");
    await mkdir(bootstrap);
    await writeFile(join(monorepo, ".npmrc"), 'node-options=--require="./npm-preload.cjs"\nlink=true\npackage-lock-only=true\n');
    const production = { ...env, NODE_ENV: "production", npm_config_offline: "true", npm_config_cache: join(temporary, "alias cache") };
    const aliased = await promisify(execFile)(spacedNode, [bin, "mcp"], { cwd: caller, env: production, timeout: 8000 });
    expect(JSON.parse(aliased.stdout.split("\n")[0]!)).toEqual({
      file: join(alias, "dist", "cli.js"), args: ["mcp"], preload: "loaded", initialCwd: bootstrap, cwd: caller,
    });
    expect(await readFile(trace, "utf8")).toBe("loaded\n");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}, 30_000);
