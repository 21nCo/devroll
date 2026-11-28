import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { binFile, cliInPath, findNpmCli, installedCli, npmLocateArgs, projectNpmrc } from "./launcher.js";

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
 * A stand-in npm whose `exec` logs its arguments and folder and prints a PATH whose node_modules/.bin sits next to a
 * fake CLI at `cliVersion`; it fails when `cliVersion` is null, and with "hang" writes its pid and never ends.
 */
async function fakeNpm(cliVersion: string | null | "hang"): Promise<{ npmCli: string; log: string }> {
  const npmDir = join(temporary, "npm", "bin");
  await mkdir(npmDir, { recursive: true });
  const cache = join(temporary, "npx-cache");
  if (cliVersion !== null && cliVersion !== "hang") await fakeCli(cache, cliVersion);
  const log = join(temporary, "npm-args.json");
  const npmCli = join(npmDir, "npm-cli.js");
  await writeFile(npmCli, [
    `require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), pid: process.pid, files: require("node:fs").readdirSync("."), npmrc: require("node:fs").existsSync(".npmrc") ? require("node:fs").readFileSync(".npmrc", "utf8") : null }));`,
    cliVersion === null
      ? 'process.stderr.write("npm error 404\\n"); process.exit(1);'
      : cliVersion === "hang"
      ? "setInterval(() => {}, 1000);"
      : `process.stdout.write(${JSON.stringify(`${join(cache, "node_modules", ".bin")}${process.platform === "win32" ? ";" : ":"}/usr/bin\n`)});`,
  ].join("\n"));
  await writeFile(join(npmDir, "package.json"), JSON.stringify({ type: "commonjs" }));
  return { npmCli, log };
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

function runBin(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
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

describe("cliInPath", () => {
  it("takes the first .bin folder whose @iterbar/cli has the exact version", async () => {
    await fakeCli(join(temporary, "old"), "0.0.1");
    const file = await fakeCli(join(temporary, "new"), version);
    const pathValue = ["/usr/bin", join(temporary, "old", "node_modules", ".bin"), join(temporary, "new", "node_modules", ".bin")].join(":");
    expect(cliInPath(pathValue, version, { platform: "linux" })).toBe(file);
    expect(cliInPath(pathValue, "9.9.9", { platform: "linux" })).toBeUndefined();
  });

  it("splits a Windows PATH on semicolons", () => {
    const files: Record<string, string> = { "C:\\npx\\node_modules\\@iterbar\\cli\\package.json": JSON.stringify({ name: "@iterbar/cli", version, bin: { iterbar: "dist/cli.js" } }) };
    const readFile = (file: string) => {
      if (!(file in files)) throw new Error("ENOENT");
      return files[file]!;
    };
    expect(cliInPath("C:\\Windows;C:\\npx\\node_modules\\.bin", version, { platform: "win32", readFile })).toBe("C:\\npx\\node_modules\\@iterbar\\cli\\dist\\cli.js");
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

describe("projectNpmrc", () => {
  const tree = (files: string[]) => ({ exists: (file: string) => files.includes(file), readFile: (file: string) => {
    if (file === "/repo/package.json") return JSON.stringify({ workspaces: ["apps/*"] });
    if (files.includes(file)) return "{}";
    throw new Error("ENOENT");
  } });

  it("takes the project root's .npmrc, else the npm workspace root's", () => {
    const own = tree(["/repo/package.json", "/repo/.npmrc", "/repo/apps/web/package.json", "/repo/apps/web/.npmrc"]);
    expect(projectNpmrc("/repo/apps/web/src", own.exists, own.readFile)).toBe(resolve("/repo/apps/web/.npmrc"));
    const root = tree(["/repo/package.json", "/repo/.npmrc", "/repo/apps/web/package.json"]);
    expect(projectNpmrc("/repo/apps/web/src", root.exists, root.readFile)).toBe(resolve("/repo/.npmrc"));
  });

  it("ignores an .npmrc above a project that is not a workspace of it, and finds none outside a project", () => {
    const files = ["/home/.npmrc", "/home/app/package.json"];
    const fs = { exists: (file: string) => files.includes(file), readFile: () => "{}" };
    expect(projectNpmrc("/home/app", fs.exists, fs.readFile)).toBeUndefined();
    expect(projectNpmrc("/tmp/x", () => false, fs.readFile)).toBeUndefined();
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
  it("asks npm for exactly this version of @iterbar/cli", () => {
    expect(npmLocateArgs(version)).toEqual(["exec", "--yes", `--package=@iterbar/cli@${version}`, "--", "node", "-p", "process.env.PATH"]);
  });

  it("runs the CLI installed next to it, with the same arguments, without npm", async () => {
    const bin = await installCopy(temporary);
    const file = await fakeCli(temporary, version);
    const result = runBin(bin, ["mcp", "--root", "/work/shop"], { npm_execpath: join(temporary, "missing", "npm-cli.js") });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ file, args: ["mcp", "--root", "/work/shop"] });
  });

  it("fetches this version through npm when no CLI is installed, or a different version is", async () => {
    const bin = await installCopy(temporary);
    await fakeCli(temporary, "0.0.1");
    const { npmCli, log } = await fakeNpm(version);
    const result = runBin(bin, ["init", "--agent", "claude"], { npm_execpath: npmCli });
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { file: string; args: string[] };
    expect(output.args).toEqual(["init", "--agent", "claude"]);
    expect(output.file).toBe(join(temporary, "npx-cache", "node_modules", "@iterbar", "cli", "dist", "cli.js"));
    const asked = JSON.parse(await readFile(log, "utf8")) as { args: string[]; cwd: string };
    expect(asked.args).toEqual(npmLocateArgs(version));
    // npm ran in an empty folder of its own, gone afterwards: no copy in the caller's project tree stands in.
    expect(asked.cwd).not.toBe(process.cwd());
    expect(basename(asked.cwd)).toMatch(/^iterbar-fetch-/u);
    expect(existsSync(asked.cwd)).toBe(false);
  });

  it("fetches with the caller's project .npmrc, in a project root of its own even when TMPDIR is inside a project", async () => {
    const bin = await installCopy(temporary);
    const { npmCli, log } = await fakeNpm(version);
    const project = join(temporary, "project");
    await mkdir(join(project, "packages", "app", "src"), { recursive: true });
    await writeFile(join(project, "package.json"), JSON.stringify({ private: true, workspaces: ["packages/*"] }));
    await writeFile(join(project, ".npmrc"), "@iterbar:registry=https://mirror.example.invalid/\n");
    await writeFile(join(project, "packages", "app", "package.json"), JSON.stringify({ name: "app" }));
    const result = runBin(bin, ["mcp"], { npm_execpath: npmCli, TMPDIR: join(project, "packages", "app"), TMP: join(project, "packages", "app"), TEMP: join(project, "packages", "app") }, join(project, "packages", "app", "src"));
    expect(result.status).toBe(0);
    const asked = JSON.parse(await readFile(log, "utf8")) as { cwd: string; files: string[]; npmrc: string | null };
    expect(asked.files.sort()).toEqual([".npmrc", "package.json"]);
    expect(asked.npmrc).toBe("@iterbar:registry=https://mirror.example.invalid/\n");
  });

  it("exits 1 with a message when npm cannot fetch the CLI", async () => {
    const bin = await installCopy(temporary);
    const { npmCli } = await fakeNpm(null);
    const result = runBin(bin, ["--help"], { npm_execpath: npmCli });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`iterbar: npm could not fetch @iterbar/cli@${version}.`);
  });

  it("exits 1 when npm's PATH has no copy of the CLI at this version", async () => {
    const bin = await installCopy(temporary);
    const { npmCli } = await fakeNpm("0.0.1");
    const result = runBin(bin, [], { npm_execpath: npmCli });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`iterbar: npm fetched @iterbar/cli@${version}, but its iterbar command was not found.`);
  });

  it.skipIf(process.platform === "win32")("stops npm and then itself when it is stopped during the fetch", async () => {
    const bin = await installCopy(temporary);
    const { npmCli, log } = await fakeNpm("hang");
    const launcher = spawn(process.execPath, [bin, "mcp"], { env: testEnv({ npm_execpath: npmCli }), stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    launcher.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    while (!existsSync(log)) await new Promise((resolve) => setTimeout(resolve, 20));
    const { pid } = JSON.parse(await readFile(log, "utf8")) as { pid: number };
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
    const result = runBin(join(packageDir, "bin", "iterbar.mjs"), ["--help"], {});
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: iterbar <command>");
    expect(result.stdout).toContain("init");
  });
});
