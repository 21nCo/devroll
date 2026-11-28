import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { binFile, cliInNpxFolder, findNpmCli, installedCli, npmFetchArgs, npxFolder, windowsShell } from "./launcher.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as { version: string };

let temporary: string;

beforeEach(async () => {
  // Resolved, as Node.js reports module paths (/var is a link to /private/var on macOS).
  temporary = await realpath(await mkdtemp(join(tmpdir(), "iterbar-launcher-")));
});

afterEach(async () => {
  await rm(temporary, { recursive: true, force: true });
});

/** A stand-in @iterbar/cli in `<folder>/node_modules`, whose command prints its file and arguments as JSON. */
async function fakeCli(folder: string, cliVersion: string): Promise<string> {
  const dir = join(folder, "node_modules", "@iterbar", "cli");
  await mkdir(join(dir, "dist"), { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "@iterbar/cli", version: cliVersion, type: "module", bin: { iterbar: "./dist/cli.js" }, exports: { "./package.json": "./package.json" } }));
  await writeFile(join(dir, "dist", "cli.js"), "process.stdout.write(JSON.stringify({ file: process.argv[1], args: process.argv.slice(2) }));\n");
  return join(dir, "dist", "cli.js");
}

/** A copy of this package (its manifest, bin and built dist) installed in `<folder>/node_modules/iterbar`. */
async function installCopy(folder: string): Promise<string> {
  const target = join(folder, "node_modules", "iterbar");
  await mkdir(target, { recursive: true });
  await cp(join(packageDir, "package.json"), join(target, "package.json"));
  await cp(join(packageDir, "bin"), join(target, "bin"), { recursive: true });
  await cp(join(packageDir, "dist"), join(target, "dist"), { recursive: true });
  return join(target, "bin", "iterbar.mjs");
}

/**
 * A stand-in npm. It logs every call's arguments, folder and pid. `config get cache` prints its cache folder, whose npx
 * folder for this version's request already holds a fake CLI at `cliVersion` (as `npm exec` would leave it); `exec`
 * fails when `cliVersion` is null, and with "hang" never ends.
 */
async function fakeNpm(cliVersion: string | null | "hang"): Promise<{ npmCli: string; log: string; cache: string }> {
  const npmDir = join(temporary, "npm", "bin");
  await mkdir(npmDir, { recursive: true });
  const cache = join(temporary, "npm-cache");
  // What `npm exec --package=@iterbar/cli@<this version>` would install, at the version given.
  if (cliVersion !== null && cliVersion !== "hang") await fakeCli(npxFolder(cache, `@iterbar/cli@${version}`), cliVersion);
  const log = join(temporary, "npm-args.json");
  const npmCli = join(npmDir, "npm-cli.js");
  await writeFile(npmCli, [
    `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), pid: process.pid }) + "\\n");`,
    `if (process.argv[2] === "config") { process.stdout.write(${JSON.stringify(`${cache}
`)}); process.exit(0); }`,
    cliVersion === null
      ? 'process.stderr.write("npm error 404\\n"); process.exit(1);'
      : cliVersion === "hang"
      ? "setInterval(() => {}, 1000);"
      : "",
  ].join("\n"));
  await writeFile(join(npmDir, "package.json"), JSON.stringify({ type: "commonjs" }));
  return { npmCli, log, cache };
}

/**
 * The environment of a command run in a test: without NODE_PATH, which pnpm's command shims set to its store's shared
 * node_modules (where this workspace's @iterbar/cli is linked), so only what a test installs is found.
 */
function testEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...process.env, ...env };
  delete result.NODE_PATH;
  return result;
}

/** The fake npm's calls, in order. */
async function npmCalls(log: string): Promise<{ args: string[]; cwd: string; pid: number }[]> {
  return (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; cwd: string; pid: number });
}

/** Runs a command in `cwd`, by default the test's own folder, so the workspace's @iterbar/cli is not the caller's. */
function runBin(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string = temporary) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: testEnv(env), cwd });
}

describe("binFile", () => {
  it("returns the iterbar command inside the package", () => {
    expect(binFile("/p", { bin: { iterbar: "./dist/cli.js" } })).toBe(resolve("/p/dist/cli.js"));
    expect(binFile("/p", { bin: { iterbar: "..x/cli.js" } })).toBe(resolve("/p/..x/cli.js"));
  });

  it("refuses a missing command or one outside the package", () => {
    expect(binFile("/p", {})).toBeUndefined();
    expect(binFile("/p", { bin: "./dist/cli.js" })).toBeUndefined();
    expect(binFile("/p", { bin: { other: "./dist/cli.js" } })).toBeUndefined();
    expect(binFile("/p", { bin: { iterbar: "../cli.js" } })).toBeUndefined();
    expect(binFile("/p", { bin: { iterbar: "." } })).toBeUndefined();
    expect(binFile("/p", { bin: { iterbar: "/elsewhere/cli.js" } })).toBeUndefined();
  });
});

describe("npxFolder", () => {
  it("is the folder npm exec installs a request into", () => {
    // As npm 10 and 11 named it for `npm exec --package=@iterbar/core@0.0.1` on a real machine.
    expect(npxFolder("/home/u/.npm", "@iterbar/core@0.0.1")).toBe(join("/home/u/.npm", "_npx", "781eb6755e465c47"));
  });

  it("holds the CLI only at the exact version, with its command file", async () => {
    const folder = join(temporary, "npx");
    expect(cliInNpxFolder(folder, version)).toBeUndefined();
    const file = await fakeCli(folder, version);
    expect(cliInNpxFolder(folder, version)).toBe(file);
    expect(cliInNpxFolder(folder, "9.9.9")).toBeUndefined();
    await rm(file);
    expect(cliInNpxFolder(folder, version)).toBeUndefined();
  });
});

describe("installedCli", () => {
  it("finds the CLI installed next to the package at the same version only", async () => {
    const file = await fakeCli(temporary, version);
    const from = pathToFileURL(join(temporary, "node_modules", "iterbar", "package.json"));
    expect(installedCli(version, from)).toBe(file);
    expect(installedCli("9.9.9", from)).toBeUndefined();
  });

  it("returns undefined when no CLI is installed", () => {
    // In a child process without NODE_PATH (see testEnv), so the workspace's own CLI is not found.
    const script = `const { installedCli } = await import(${JSON.stringify(pathToFileURL(join(packageDir, "dist", "launcher.js")).href)});`
      + `process.stdout.write(String(installedCli(${JSON.stringify(version)}, ${JSON.stringify(pathToFileURL(join(temporary, "node_modules", "iterbar", "package.json")).href)})));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8", env: testEnv({}) });
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("undefined");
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

describe("the iterbar command", () => {
  it("asks npm for exactly this version of @iterbar/cli in a given cache, running only a shell builtin", () => {
    const fetch = ["exec", "--yes", "--prefer-online", "--no-prefer-offline", "--cache=/c a/npm", `--package=@iterbar/cli@${version}`];
    // A no-op builtin of a shell named by path: nothing npm would look up on its PATH (project bins first) runs.
    expect(npmFetchArgs(version, "/c a/npm", "linux")).toEqual([...fetch, "--script-shell=/bin/sh", "--call", ":"]);
    expect(npmFetchArgs(version, "/c a/npm", "win32", { ComSpec: "C:\\Windows\\system32\\cmd.exe" })).toEqual([...fetch, "--script-shell=C:\\Windows\\system32\\cmd.exe", "--call", "rem"]);
    // Never a cmd.exe looked up by name: else System32 under SystemRoot, else none.
    expect(npmFetchArgs(version, "/c a/npm", "win32", { ComSpec: "cmd.exe", SystemRoot: "C:\\Windows" })).toEqual([...fetch, "--script-shell=C:\\Windows\\System32\\cmd.exe", "--call", "rem"]);
    expect(npmFetchArgs(version, "/c a/npm", "win32", {})).toBeUndefined();
    expect(windowsShell({ windir: "D:\\Win" })).toBe("D:\\Win\\System32\\cmd.exe");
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

  it("fetches this version through npm when no CLI is installed, or a different version is", async () => {
    const bin = await installCopy(temporary);
    await fakeCli(temporary, "0.0.1");
    const { npmCli, log, cache } = await fakeNpm(version);
    const result = runBin(bin, ["init", "--agent", "claude"], { npm_execpath: npmCli }, temporary);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { file: string; args: string[] };
    expect(output.args).toEqual(["init", "--agent", "claude"]);
    expect(output.file).toBe(join(npxFolder(cache, `@iterbar/cli@${version}`), "node_modules", "@iterbar", "cli", "dist", "cli.js"));
    const calls = await npmCalls(log);
    // The cache first, then the fetch into that very cache.
    expect(calls.map((call) => call.args)).toEqual([["config", "get", "cache", "--workspaces=false"], npmFetchArgs(version, cache)]);
    // npm runs in the caller's folder, where the project's npm config applies as it does to npx.
    expect(calls.every((call) => call.cwd === temporary)).toBe(true);
  });

  it("exits 1 with a message when npm cannot fetch the CLI", async () => {
    const bin = await installCopy(temporary);
    const { npmCli } = await fakeNpm(null);
    const result = runBin(bin, ["--help"], { npm_execpath: npmCli });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`iterbar: npm could not fetch @iterbar/cli@${version} from the registry (offline?).`);
    expect(result.stderr).toContain(`npm install --save-dev @iterbar/cli@${version}`);
  });

  it("exits 1 when npm's npx cache has no copy of the CLI at this version", async () => {
    const bin = await installCopy(temporary);
    const { npmCli } = await fakeNpm("0.0.1");
    const result = runBin(bin, [], { npm_execpath: npmCli });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`iterbar: npm found @iterbar/cli@${version} in this project or a global install, not in its npx cache.`);
    expect(result.stderr).toContain(`npm install --save-dev @iterbar/cli@${version}`);
  });

  it.skipIf(process.platform === "win32")("stops npm and then itself when it is stopped during the fetch", async () => {
    const bin = await installCopy(temporary);
    const { npmCli, log } = await fakeNpm("hang");
    const launcher = spawn(process.execPath, [bin, "mcp"], { cwd: temporary, env: testEnv({ npm_execpath: npmCli }), stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    launcher.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    // The fetch is npm's second call, after `config get cache`.
    const fetchCall = async () => (existsSync(log) ? (await npmCalls(log)).find((call) => call.args[0] === "exec") : undefined);
    while ((await fetchCall()) === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
    const pid = (await fetchCall())!.pid;
    const ended = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => launcher.once("exit", (code, signal) => resolve([code, signal])));
    launcher.kill("SIGTERM");
    expect(await ended).toEqual([null, "SIGTERM"]);
    expect(stderr).toBe("");
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let tries = 0; alive() && tries < 50; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alive()).toBe(false);
  });

  it("runs the workspace CLI from this checkout", () => {
    const result = runBin(join(packageDir, "bin", "iterbar.mjs"), ["--help"], {}, packageDir);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: iterbar <command>");
    expect(result.stdout).toContain("init");
  });
});
