// The `iterbar` command of this package. It runs the Iterbar command line, @iterbar/cli, at exactly this package's
// version. A copy installed next to this package, or in the caller's project, is loaded into this same process, so it
// alone reads the terminal and stdin (the MCP server talks over them), gets every signal and sets the exit code.
// Otherwise npm runs it, exactly as `npx @iterbar/cli@<version>` would, with this process's terminal and stdin, and
// this process passes signals on and exits as it did. This package depends on none of the CLI's packages, so
// `import ... from "iterbar"` never installs them. Only node: modules here.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The package that holds the command line. */
export const CLI_PACKAGE = "@iterbar/cli";
/** Its command. */
export const CLI_BIN = "iterbar";

type ReadFile = (file: string, encoding: "utf8") => string;
type PathApi = typeof path.posix;

interface Manifest {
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

/** The version in the manifest at `manifestUrl`: this package's own, which is the CLI version it runs. */
export function ownVersion(manifestUrl: URL, readFile: ReadFile = readFileSync): string {
  const version = readManifest(fileURLToPath(manifestUrl), readFile)?.version;
  if (typeof version !== "string") throw new Error(`iterbar: ${manifestUrl.href} has no version`);
  return version;
}

/**
 * The file of the `iterbar` command that the CLI package at `packageDir` declares, or undefined when it declares none
 * or names a file outside the package.
 */
export function binFile(packageDir: string, manifest: Manifest, paths: PathApi = path): string | undefined {
  const bin = manifest.bin;
  const file = typeof bin === "object" && bin !== null ? (bin as Record<string, unknown>)[CLI_BIN] : undefined;
  if (typeof file !== "string") return undefined;
  const resolved = paths.resolve(packageDir, file);
  const relative = paths.relative(packageDir, resolved);
  // A file named `..x` inside the package is fine; `..` or `../x` is outside it.
  if (relative === "" || relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) return undefined;
  return resolved;
}

/** Whether `manifest` is the CLI package at exactly `version`. */
function isCli(manifest: Manifest | undefined, version: string): manifest is Manifest {
  return manifest?.name === CLI_PACKAGE && manifest.version === version;
}

/**
 * The command file of the CLI installed where Node.js resolves packages from `from` (this package's own location), when
 * it is exactly `version`; undefined otherwise. A project that installs @iterbar/cli itself (with iterbar, as its
 * optional peer) runs it without a download.
 */
export function installedCli(version: string, from: string | URL, readFile: ReadFile = readFileSync): string | undefined {
  let manifestFile: string;
  try {
    manifestFile = createRequire(from).resolve(`${CLI_PACKAGE}/package.json`);
  } catch {
    return undefined;
  }
  const manifest = readManifest(manifestFile, readFile);
  return isCli(manifest, version) ? binFile(path.dirname(manifestFile), manifest) : undefined;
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
 * The npm arguments that run the CLI at `version` with `args`, as `npx @iterbar/cli@<version>` does: npm finds or
 * fetches it (its cache, registry, workspace and offline settings apply as usual) and runs its `iterbar` command, which
 * npm puts first on the command's PATH. `--prefer-online` with `--no-prefer-offline` (which a prefer-offline setting
 * would otherwise win over) makes npm check the registry's metadata, so a version published after npm last cached the
 * package's metadata is found. npm quotes the arguments after the command for its shell.
 */
export function npmRunArgs(version: string, args: readonly string[]): string[] {
  return ["exec", "--yes", "--prefer-online", "--no-prefer-offline", `--package=${CLI_PACKAGE}@${version}`, "--", CLI_BIN, ...args];
}

/**
 * Set for the CLI npm runs. Should npm run this launcher again instead (it takes a copy of the CLI nested in the
 * project's tree for the request, then finds only this package's `iterbar` command), the second launcher stops rather
 * than start npm again, round and round.
 */
export const LAUNCHED_ENV = "ITERBAR_LAUNCHER_VERSION";

/**
 * The folder this command ran in, for the CLI npm runs: `npm exec` starts it in an npm workspace package's own folder,
 * and the CLI goes back to this one (from 0.2.0 on).
 */
export const CWD_ENV = "ITERBAR_LAUNCHER_CWD";

/** Thrown with the message the command prints before it exits with status 1. */
export class LauncherError extends Error {}

/** The signals that stop the launcher; while npm runs the CLI, each is passed on to npm (SIGHUP as SIGTERM). */
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Runs the CLI at `version` through npm with `args` and this process's terminal and stdin, passing stop signals on.
 * Resolves with how npm ended (its exit code, or the signal that ended it) and the stop signal this process got, if any.
 */
export async function runWithNpm(version: string, args: readonly string[]): Promise<{ code: number | null; signal: NodeJS.Signals | null; stoppedBy?: NodeJS.Signals }> {
  const npmCli = findNpmCli();
  const spec = `${CLI_PACKAGE}@${version}`;
  if (npmCli === undefined && process.platform === "win32") throw new LauncherError(`could not find npm. Run npx ${spec} instead.`);
  // Without npm_execpath on macOS and Linux, `npm` from PATH is an executable script, started without a shell.
  const argv = npmRunArgs(version, args);
  const [command, commandArgs] = npmCli ? [process.execPath, [npmCli, ...argv]] : ["npm", argv];
  const child = spawn(command, commandArgs, { stdio: "inherit", env: { ...process.env, [LAUNCHED_ENV]: version, [CWD_ENV]: process.cwd() } });
  // npm passes SIGINT and SIGTERM on to the command it runs, but not SIGHUP: a hangup reaches npm as SIGTERM.
  let stoppedBy: NodeJS.Signals | undefined;
  const pass = (signal: NodeJS.Signals) => {
    stoppedBy ??= signal;
    child.kill(signal === "SIGHUP" ? "SIGTERM" : signal);
  };
  for (const signal of STOP_SIGNALS) process.on(signal, pass);
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", (error) => reject(new LauncherError(`could not start npm: ${error.message}`)));
      child.once("exit", (code, signal) => resolve({ code, signal, ...(stoppedBy ? { stoppedBy } : {}) }));
    });
  } finally {
    for (const signal of STOP_SIGNALS) process.off(signal, pass);
  }
}

/**
 * Ends this process as npm ended: with its exit code, or by the signal that ended it (128 + its number if it lives).
 * Stopped by a signal itself, it ends by that signal once npm has ended.
 */
function exitLike({ code, signal, stoppedBy }: { code: number | null; signal: NodeJS.Signals | null; stoppedBy?: NodeJS.Signals }): void {
  if (stoppedBy !== undefined) signal = stoppedBy;
  if (signal === null) {
    process.exitCode = code ?? 1;
    return;
  }
  process.exitCode = 128 + (constants.signals[signal] ?? 0);
  process.kill(process.pid, signal);
}

/**
 * Runs the `iterbar` command: the CLI at this package's version, installed next to this package or in the caller's
 * project (loaded as if Node.js had been started on it, with the same arguments), else through npm.
 */
export async function run(manifestUrl: URL): Promise<void> {
  const args = process.argv.slice(2);
  try {
    const version = ownVersion(manifestUrl);
    // The copy installed next to this package, else one the caller's project has (this package may be installed
    // globally), else npm's.
    const file = installedCli(version, manifestUrl) ?? installedCli(version, pathToFileURL(path.join(process.cwd(), "package.json")));
    if (file !== undefined) {
      process.argv = [process.argv[0] ?? process.execPath, file, ...args];
      await import(pathToFileURL(file).href);
      return;
    }
    const spec = `${CLI_PACKAGE}@${version}`;
    if (process.env[LAUNCHED_ENV] !== undefined) {
      throw new LauncherError(`npm ran this command again instead of ${spec}: it found a copy nested in this project's `
        + `node_modules, whose command it does not run. Install it in the project with: npm install --save-dev ${spec}`);
    }
    exitLike(await runWithNpm(version, args));
  } catch (error) {
    process.stderr.write(`${error instanceof LauncherError ? `iterbar: ${error.message}` : String(error instanceof Error ? error.message : error)}\n`);
    process.exitCode = 1;
  }
}
