// The command of a front-door package (`iterbar`, `diffpanel`). It runs the product's command line, its CLI package, at
// exactly the front door's version. A copy installed next to the front door, or in the caller's project, is loaded into
// this same process, so it alone reads the terminal and stdin, gets every signal and sets the exit code. Otherwise npm
// resolves or fetches the exact version, then this process starts its bin directly and forwards stop signals to it.
// A front door depends on none of the CLI's packages, so importing it never
// installs them. Each front door bundles this file into its own dist, so only node: modules here.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { constants } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What a front door's command runs. */
export interface LauncherConfig {
  /** The package that holds the command line, such as `@iterbar/cli`. */
  readonly cliPackage: string;
  /** Its command, such as `iterbar`; also the prefix of the launcher's own messages. */
  readonly cliBin: string;
  /**
   * Set to the version for a CLI resolved through npm; also guards against a launcher accidentally re-entering itself.
   */
  readonly launchedEnv: string;
  /**
   * Set to the caller's folder (see callerFolder) for a CLI resolved through npm, which npm starts in its own folder.
   */
  readonly cwdEnv: string;
}

type ReadFile = (file: string, encoding: "utf8") => string;
type PathApi = typeof path.posix;

export interface Manifest {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly bin?: unknown;
}

function readManifest(file: string, readFile: ReadFile): Manifest | undefined {
  try {
    const parsed: unknown = JSON.parse(readFile(file, "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Manifest) : undefined;
  } catch {
    return undefined;
  }
}

/** The version in the manifest at `manifestUrl`: the front door's own, which is the CLI version it runs. */
export function ownVersion(config: LauncherConfig, manifestUrl: URL, readFile: ReadFile = readFileSync): string {
  const version = readManifest(fileURLToPath(manifestUrl), readFile)?.version;
  if (typeof version !== "string") throw new Error(`${config.cliBin}: ${manifestUrl.href} has no version`);
  return version;
}

/**
 * The file of the CLI's command that the CLI package at `packageDir` declares, or undefined when it declares none or
 * names a file outside the package.
 */
export function binFile(config: LauncherConfig, packageDir: string, manifest: Manifest, paths: PathApi = path): string | undefined {
  const bin = manifest.bin;
  const file = typeof bin === "object" && bin !== null ? (bin as Record<string, unknown>)[config.cliBin] : undefined;
  if (typeof file !== "string") return undefined;
  const resolved = paths.resolve(packageDir, file);
  const relative = paths.relative(packageDir, resolved);
  // A file named `..x` inside the package is fine; `..` or `../x` is outside it.
  if (relative === "" || relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) return undefined;
  return resolved;
}

/** Whether `manifest` is the CLI package at exactly `version`. */
function isCli(config: LauncherConfig, manifest: Manifest | undefined, version: string): manifest is Manifest {
  return manifest?.name === config.cliPackage && manifest.version === version;
}

/**
 * The command file of the CLI installed where Node.js resolves packages from `from` (the front door's own location),
 * when it is exactly `version`; undefined otherwise. A project that installs the CLI itself runs it without a download.
 */
export function installedCli(config: LauncherConfig, version: string, from: string | URL, readFile: ReadFile = readFileSync): string | undefined {
  let manifestFile: string;
  try {
    manifestFile = createRequire(from).resolve(`${config.cliPackage}/package.json`);
  } catch {
    return undefined;
  }
  const manifest = readManifest(manifestFile, readFile);
  if (!isCli(config, manifest, version)) return undefined;
  const file = binFile(config, path.dirname(manifestFile), manifest);
  // A copy whose command file is missing (a broken install) is left to npm, as if it were not installed.
  return file && statSync(file, { throwIfNoEntry: false })?.isFile() ? file : undefined;
}

/**
 * The npm-cli.js to run as `node <npm-cli.js>` with no shell, so arguments reach npm unchanged; undefined when none is
 * found. Prefers the npm that started this command (npx and npm exec set npm_execpath). On Windows, npm is npm.cmd, a
 * shim for node_modules\npm\bin\npm-cli.js in its own folder, so it then takes the first PATH folder holding both, and
 * finally the npm installed with Node.js. Elsewhere the caller runs `npm` from PATH, which needs no shell.
 */
export function findNpmCli(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly exists?: (file: string) => boolean;
} = {}): string | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const paths = platform === "win32" ? path.win32 : path.posix;
  const launcher = env.npm_execpath;
  if (launcher && /(?:^|[\\/])np[mx]-cli\.js$/u.test(launcher)) {
    const npmCli = paths.join(paths.dirname(launcher), "npm-cli.js");
    if (exists(npmCli)) return npmCli;
  }
  if (platform !== "win32") return undefined;
  const cliIn = (folder: string) => paths.join(folder, "node_modules", "npm", "bin", "npm-cli.js");
  for (const folder of (env.PATH ?? env.Path ?? "").split(";").filter(Boolean)) {
    if (exists(paths.join(folder, "npm.cmd")) && exists(cliIn(folder))) return cliIn(folder);
  }
  const bundled = cliIn(paths.dirname(options.execPath ?? process.execPath));
  return exists(bundled) ? bundled : undefined;
}

/**
 * Ask npm to resolve or fetch the CLI and report the environment it prepared, without asking its shell to run the CLI.
 * npm applies its usual cache, registry, workspace and offline settings.
 * `--prefer-online` with `--no-prefer-offline` (which a prefer-offline setting would
 * otherwise win over) makes npm check the registry's metadata, so a version published after npm last cached the
 * package's metadata is found.
 */
export function npmResolveArgs(config: LauncherConfig, version: string): string[] {
  const windows = process.platform === "win32";
  const shell = windows ? process.env.ComSpec ?? "cmd.exe" : "/bin/sh";
  // Ask the shell itself for the environment, so npm's Node preloads only run with the actual CLI.
  const command = windows
    ? `""${shell}" /d /u /s /c "echo DEVROLL_NPM_ENV_BEGIN&set PATH&set NODE_OPTIONS 2>nul&set npm_config_local_prefix 2>nul&cd&echo DEVROLL_NPM_ENV_END&exit /b 0""`
    // pwd prints the folder outside a command substitution (which would drop a folder name's trailing newlines); the end
    // marker frames it, so anything written after the report (a preload's output at exit, say) is not read as part of it.
    : `printf 'DEVROLL_NPM_ENV_BEGIN\\000%s\\000%s\\000%s\\000' "$PATH" "$NODE_OPTIONS" "$npm_config_local_prefix" && pwd -P && printf '\\000DEVROLL_NPM_ENV_END'`;
  return ["exec", "--yes", "--prefer-online", "--no-prefer-offline", `--package=${config.cliPackage}@${version}`,
    `--script-shell=${shell}`, "--call", command];
}

interface NpmEnvironment {
  /** The PATH npm prepared for the command (with the fetched or local packages' bin folders). */
  readonly npmPath: string;
  readonly nodeOptions: string | undefined;
  /** The project root npm worked from (npm_config_local_prefix), when it reported one. */
  readonly projectRoot: string | undefined;
  /** The folder npm started the command in. */
  readonly npmCwd: string;
}

function readNpmEnvironment(output: Buffer): NpmEnvironment {
  let npmPath: string | undefined;
  let nodeOptions: string | undefined;
  let projectRoot: string | undefined;
  let npmCwd: string | undefined;
  if (process.platform === "win32") {
    // cmd /u writes UTF-16LE. Isolate its report before decoding any surrounding npm output.
    const start = Buffer.from("DEVROLL_NPM_ENV_BEGIN\r\n", "utf16le");
    const end = Buffer.from("\r\nDEVROLL_NPM_ENV_END\r\n", "utf16le");
    const begin = output.lastIndexOf(start);
    const finish = output.indexOf(end, begin + start.length);
    if (begin >= 0 && finish >= 0) {
      // Each line ends with exactly CRLF; nothing else is trimmed, so a folder keeps trailing spaces.
      const lines = output.subarray(begin + start.length, finish).toString("utf16le").split("\r\n");
      npmCwd = lines.pop();
      npmPath = lines.find((line) => /^path=/iu.test(line))?.slice("path=".length);
      nodeOptions = lines.find((line) => /^node_options=/iu.test(line))?.slice("node_options=".length);
      projectRoot = lines.find((line) => /^npm_config_local_prefix=/iu.test(line))?.slice("npm_config_local_prefix=".length);
    }
  } else {
    const text = output.toString("utf8");
    const begin = text.lastIndexOf("DEVROLL_NPM_ENV_BEGIN\0");
    const finish = text.indexOf("\0DEVROLL_NPM_ENV_END", begin);
    if (begin >= 0 && finish >= 0) {
      const fields = text.slice(begin + "DEVROLL_NPM_ENV_BEGIN\0".length, finish).split("\0");
      // pwd ends the folder with one newline; only that one is removed.
      if (fields.length === 4 && fields[3]!.endsWith("\n")) {
        [npmPath, nodeOptions, projectRoot] = fields;
        npmCwd = fields[3]!.slice(0, -1);
      }
    }
  }
  if (npmPath === undefined || !npmCwd || !path.isAbsolute(npmCwd)) {
    throw new LauncherError("could not read the environment prepared by npm");
  }
  return {
    npmPath,
    nodeOptions: nodeOptions || undefined,
    projectRoot: projectRoot && path.isAbsolute(projectRoot) ? projectRoot : undefined,
    npmCwd,
  };
}

/**
 * The folder the command was run from. `npx <name>` (or `npm exec`) run in a folder inside an npm workspace package
 * starts the command in that package's own folder, and npm records the folder it was run from in INIT_CWD. npm sets
 * INIT_CWD on every run, so an outer `npm run` (whose scripts run in the package's folder on purpose) shows as
 * npm_command `run-script` instead. A value only inherited (a command npx started, which starts this one elsewhere) is
 * ignored: npm must have run this command itself (npm_lifecycle_script is just `bin`, as npx and `npm exec -- <bin>`
 * set it, not a `-c` command or a wrapper), in the package folder its npm_package_json names, and the folder taken must
 * lie inside it.
 */
export function callerFolder(bin: string, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const init = env.INIT_CWD;
  if (env.npm_command !== "exec" || env.npm_lifecycle_event !== "npx" || !init || !path.isAbsolute(init)) return cwd;
  // npm quotes the command it runs: in double quotes in some versions, single in others (npm 11.19 on Linux).
  if (![bin, `"${bin}"`, `'${bin}'`].includes(env.npm_lifecycle_script ?? "")) return cwd;
  const manifest = env.npm_package_json;
  if (!manifest || !path.isAbsolute(manifest) || realFolder(path.dirname(manifest)) !== realFolder(cwd)) return cwd;
  const relative = path.relative(cwd, init);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return cwd;
  return statSync(init, { throwIfNoEntry: false })?.isDirectory() ? init : cwd;
}

/** The real path of a folder, or undefined when it cannot be read. */
function realFolder(folder: string): string | undefined {
  try {
    return realpathSync(folder);
  } catch {
    return undefined;
  }
}

/** Thrown with the message the command prints before it exits with status 1. */
export class LauncherError extends Error {}

/** The signals that stop the launcher. */
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** How the child ended, and the stop signal this process got, if any. */
interface ChildEnd {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stoppedBy?: NodeJS.Signals;
}

/**
 * Waits for `child` to end, passing stop signals on to it. With `onlySigterm`, only SIGTERM is passed on: in a terminal,
 * Ctrl+C and a hangup already reach the whole process group, child included, and a second one would make a CLI that
 * stops gracefully on the first quit at once.
 */
async function waitForChild(child: ChildProcess, command: string, onlySigterm = false, fallback?: () => ChildProcess): Promise<ChildEnd> {
  let stoppedBy: NodeJS.Signals | undefined;
  const pass = (signal: NodeJS.Signals) => {
    stoppedBy ??= signal;
    if (onlySigterm && signal !== "SIGTERM") return;
    // Windows console events reach the child too. Forwarding them with kill would terminate it abruptly.
    if (process.platform === "win32" && signal !== "SIGTERM") return;
    // npm and the CLIs handle SIGTERM as a request to stop, including when the terminal hangs up.
    child.kill(signal === "SIGHUP" ? "SIGTERM" : signal);
  };
  for (const signal of STOP_SIGNALS) process.on(signal, pass);
  try {
    return await new Promise((resolve, reject) => {
      const watch = (current: ChildProcess) => {
        current.once("error", (error: NodeJS.ErrnoException) => {
          if (current !== child) return;
          // Not found: start `fallback` in its place (once), with the same signal handlers.
          if (fallback && error.code === "ENOENT" && current.pid === undefined) {
            // A stop signal that came before this one failed to start: end by it rather than start the fallback.
            if (stoppedBy) {
              resolve({ code: null, signal: null, stoppedBy });
              return;
            }
            child = fallback();
            fallback = undefined;
            watch(child);
          } else {
            reject(new LauncherError(`could not start ${command}: ${error.message}`));
          }
        });
        current.once("close", (code, signal) => {
          if (current === child) resolve({ code, signal, ...(stoppedBy ? { stoppedBy } : {}) });
        });
      };
      watch(child);
    });
  } finally {
    for (const signal of STOP_SIGNALS) process.off(signal, pass);
  }
}

/** An exact CLI package returned by npm, with a bin file we can run ourselves. */
function packageBin(config: LauncherConfig, version: string, dir: string): string | undefined {
  const manifest = readManifest(path.join(dir, "package.json"), readFileSync);
  if (!isCli(config, manifest, version)) return undefined;
  const file = binFile(config, dir, manifest);
  return file && statSync(file, { throwIfNoEntry: false })?.isFile() ? file : undefined;
}

interface NpmTree {
  readonly version?: string;
  readonly path?: string;
  readonly dependencies?: Record<string, NpmTree>;
}

/** Check installed package paths from npm's inventory, including packages installed under aliases. */
function listedPackageBin(config: LauncherConfig, version: string, output: string): string | undefined {
  let tree: NpmTree;
  try {
    tree = JSON.parse(output);
  } catch {
    return undefined;
  }
  const queue = [tree];
  for (const node of queue) {
    if (!node || typeof node !== "object") continue;
    if (node.version === version && typeof node.path === "string" && path.isAbsolute(node.path)) {
      const file = packageBin(config, version, node.path);
      if (file) return file;
    }
    for (const dependency of Object.values(node.dependencies ?? {})) queue.push(dependency);
  }
  return undefined;
}

async function runWithNpm(config: LauncherConfig, version: string, args: readonly string[], caller: string): Promise<ChildEnd> {
  const npmCli = findNpmCli();
  const spec = `${config.cliPackage}@${version}`;
  if (npmCli === undefined && process.platform === "win32") throw new LauncherError(`could not find npm. Run npx ${spec} instead.`);
  const env = { ...process.env, [config.launchedEnv]: version, [config.cwdEnv]: caller };
  const npmOutput = async (argv: string[], cwd = process.cwd(), npmEnv: NodeJS.ProcessEnv = env) => {
    const child = npmCli
      ? spawn(process.execPath, [npmCli, ...argv], { cwd, stdio: ["inherit", "pipe", "inherit"], env: npmEnv })
      : spawn("npm", argv, { cwd, stdio: ["inherit", "pipe", "inherit"], env: npmEnv });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    const end = await waitForChild(child, "npm");
    return { end, output: Buffer.concat(chunks) };
  };
  const probe = await npmOutput(npmResolveArgs(config, version));
  if (probe.end.code !== 0 || probe.end.stoppedBy) return probe.end;
  const { npmPath, nodeOptions, projectRoot, npmCwd } = readNpmEnvironment(probe.output);

  let file: string | undefined;
  for (const binDir of npmPath.split(path.delimiter)) {
    if (path.isAbsolute(binDir) && path.basename(binDir) === ".bin" && path.basename(path.dirname(binDir)) === "node_modules") {
      file = packageBin(config, version, path.join(binDir, "..", config.cliPackage));
      if (file) break;
    }
  }
  if (!file) {
    // npm exec can use a nested or aliased package without exposing its canonical path. It looks through the whole
    // project, so the listing runs from the project root (not a workspace's folder, which would limit it to that
    // workspace) and at any depth (a depth setting in .npmrc would otherwise cut it short).
    const listing = await npmOutput(["ls", "--all", "--depth=Infinity", "--json", "--long", "--no-parseable", "--no-link",
      "--no-package-lock-only", "--include-workspace-root", "--include=prod", "--include=dev", "--include=optional", "--include=peer"],
    // Without the caller's NODE_OPTIONS: a preload could write into the JSON, or be relative to another folder.
    projectRoot, { ...env, NODE_OPTIONS: undefined });
    if (listing.end.signal || listing.end.stoppedBy) return listing.end;
    file = listedPackageBin(config, version, listing.output.toString("utf8"));
  }
  if (!file) throw new LauncherError(`could not find the command for ${spec}. Install it in the project with: npm install --save-dev ${spec}`);
  // Node resolves relative preloads from npm's selected directory. The CLI then restores the caller's folder.
  // `node` by name, found on npm's PATH by the system as the bin's `#!/usr/bin/env node` line would (a project may supply
  // its own Node.js in node_modules/.bin). Only if that PATH holds none (npm started by an absolute path to Node.js,
  // say) does the CLI run on the Node.js running this launcher.
  const argv = [file, ...args];
  const options = { cwd: npmCwd, stdio: "inherit" as const, env: { ...env, PATH: npmPath, NODE_OPTIONS: nodeOptions } };
  const cli = spawn("node", argv, options);
  // Without a terminal no Ctrl+C or hangup reaches the CLI by itself (a supervisor signals this process alone), so
  // every stop signal is passed on then.
  const terminal = Boolean(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY);
  return waitForChild(cli, config.cliBin, terminal, () => spawn(process.execPath, argv, options));
}

/**
 * Ends this process as the child ended. If it received a stop signal, it exits by that signal once the child ends.
 */
function exitLike({ code, signal, stoppedBy }: ChildEnd): void {
  if (stoppedBy !== undefined) signal = stoppedBy;
  if (signal === null) {
    process.exitCode = code ?? 1;
    return;
  }
  process.exitCode = 128 + (constants.signals[signal] ?? 0);
  process.kill(process.pid, signal);
}

/**
 * Runs the front door's command: the CLI at the version in the front door's manifest at `manifestUrl`, installed next to
 * the front door or in the caller's project (loaded as if Node.js had been started on it, with the same arguments),
 * else through npm.
 */
export async function run(config: LauncherConfig, manifestUrl: URL): Promise<void> {
  const args = process.argv.slice(2);
  try {
    const version = ownVersion(config, manifestUrl);
    const caller = callerFolder(config.cliBin);
    // The copy installed next to the front door, else one the caller's project has (the front door may be installed
    // globally), else npm's.
    const file = installedCli(config, version, manifestUrl)
      ?? installedCli(config, version, pathToFileURL(path.join(caller, "package.json")));
    if (file !== undefined) {
      // Back to the folder the command was run from, as the CLI does itself with cwdEnv when npm starts it.
      process.chdir(caller);
      process.argv = [process.argv[0] ?? process.execPath, file, ...args];
      await import(pathToFileURL(file).href);
      return;
    }
    const spec = `${config.cliPackage}@${version}`;
    if (process.env[config.launchedEnv] !== undefined) {
      throw new LauncherError(`npm ran this command again instead of ${spec}. Install it in the project with: npm install --save-dev ${spec}`);
    }
    exitLike(await runWithNpm(config, version, args, caller));
  } catch (error) {
    process.stderr.write(`${error instanceof LauncherError ? `${config.cliBin}: ${error.message}` : String(error instanceof Error ? error.message : error)}\n`);
    process.exitCode = 1;
  }
}

/** The command of a front door: `run(new URL("../package.json", import.meta.url))` from its bin. */
export function createLauncher(config: LauncherConfig): { readonly run: (manifestUrl: URL) => Promise<void> } {
  return { run: (manifestUrl) => run(config, manifestUrl) };
}
