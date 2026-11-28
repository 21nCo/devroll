// The `iterbar` command of this package. It runs the Iterbar command line, @iterbar/cli, at exactly this package's
// version: the copy installed next to this package when there is one, or else the one npm fetches (as
// `npm exec --package=@iterbar/cli@<version>` would). The CLI is then loaded into this same process, so it alone reads
// the terminal and stdin (the MCP server talks over them), gets every signal and sets the exit code. This package
// depends on none of the CLI's packages, so `import ... from "iterbar"` never installs them. Only node: modules here.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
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
 * The command file of the CLI that npm fetched, found through the PATH `npm exec` reported: the first
 * <folder>/node_modules/.bin entry whose <folder>/node_modules/@iterbar/cli is the CLI at `version`.
 */
export function cliInPath(pathValue: string, version: string, options: { readonly platform?: NodeJS.Platform; readonly readFile?: ReadFile } = {}): string | undefined {
  const paths = (options.platform ?? process.platform) === "win32" ? path.win32 : path.posix;
  const readFile = options.readFile ?? readFileSync;
  for (const folder of pathValue.split(paths.delimiter)) {
    if (paths.basename(folder) !== ".bin" || paths.basename(paths.dirname(folder)) !== "node_modules") continue;
    const packageDir = paths.join(paths.dirname(folder), ...CLI_PACKAGE.split("/"));
    const manifest = readManifest(paths.join(packageDir, "package.json"), readFile);
    if (!isCli(manifest, version)) continue;
    const file = binFile(packageDir, manifest, paths);
    if (file !== undefined) return file;
  }
  return undefined;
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

/** The npm arguments that fetch the CLI at `version` and print the PATH npm would run it with. */
export function npmLocateArgs(version: string): string[] {
  return ["exec", "--yes", `--package=${CLI_PACKAGE}@${version}`, "--", "node", "-p", "process.env.PATH"];
}

/** Thrown with the message the command prints before it exits with status 1. */
export class LauncherError extends Error {}

/** Thrown once a stop signal has been raised again on this process: nothing is left to print. */
class StoppedError extends Error {}

/**
 * The project npm config (`.npmrc`) npm would read when started in `cwd`: the one in its project root, the nearest
 * folder up from `cwd` with a package.json or node_modules, or else in the npm workspace root above it. `undefined`
 * when there is none. The fetch runs in a folder of its own, so this file is copied there: a registry mirror, scoped
 * registry, auth or proxy the project sets still applies.
 */
export function projectNpmrc(cwd: string, exists: (file: string) => boolean = existsSync, readFile: ReadFile = readFileSync): string | undefined {
  let projectRoot: string | undefined;
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (projectRoot === undefined && (exists(path.join(dir, "package.json")) || exists(path.join(dir, "node_modules")))) {
      projectRoot = dir;
      if (exists(path.join(dir, ".npmrc"))) return path.join(dir, ".npmrc");
    } else if (projectRoot !== undefined && Array.isArray((readManifest(path.join(dir, "package.json"), readFile) as { workspaces?: unknown } | undefined)?.workspaces)) {
      return exists(path.join(dir, ".npmrc")) ? path.join(dir, ".npmrc") : undefined;
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** The signals that stop the launcher; while npm fetches the CLI, each is passed on to npm first. */
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * The command file of the CLI at `version`, fetched by npm. npm's own messages go to stderr; stdout carries only the
 * PATH it reports, so nothing reaches an MCP client before the server starts. npm runs in an empty project of its own
 * (a package.json, so npm never takes a project above it for the root, and the caller's project `.npmrc`), so a copy of
 * the CLI somewhere in the caller's project tree (nested under another package, off npm's PATH) never stands in for
 * the fetch. A stop signal while npm runs stops npm too, and then this process, as the signal would have.
 */
export async function fetchCli(version: string): Promise<string> {
  const npmCli = findNpmCli();
  const spec = `${CLI_PACKAGE}@${version}`;
  if (npmCli === undefined && process.platform === "win32") throw new LauncherError(`could not find npm. Run npx ${spec} instead.`);
  // Without npm_execpath on macOS and Linux, `npm` from PATH is an executable script, started without a shell.
  const [command, argv] = npmCli ? [process.execPath, [npmCli, ...npmLocateArgs(version)]] : ["npm", npmLocateArgs(version)];
  const cwd = mkdtempSync(path.join(tmpdir(), "iterbar-fetch-"));
  try {
    writeFileSync(path.join(cwd, "package.json"), '{ "private": true }\n');
    const npmrc = projectNpmrc(process.cwd());
    if (npmrc !== undefined) copyFileSync(npmrc, path.join(cwd, ".npmrc"));
  } catch (error) {
    rmSync(cwd, { recursive: true, force: true });
    throw error;
  }
  const child = spawn(command, argv, { cwd, stdio: ["ignore", "pipe", "inherit"] });
  let stoppedBy: NodeJS.Signals | undefined;
  const stop = (signal: NodeJS.Signals) => {
    stoppedBy ??= signal;
    child.kill(signal);
  };
  for (const signal of STOP_SIGNALS) process.on(signal, stop);
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  let result: { status: number | null; error?: Error };
  try {
    result = await new Promise((resolve) => {
      child.once("error", (error) => resolve({ status: null, error }));
      child.once("close", (status) => resolve({ status }));
    });
  } finally {
    for (const signal of STOP_SIGNALS) process.off(signal, stop);
    rmSync(cwd, { recursive: true, force: true });
  }
  if (stoppedBy !== undefined) {
    // With its handler gone, the signal ends this process as it would have without the fetch.
    process.kill(process.pid, stoppedBy);
    throw new StoppedError();
  }
  if (result.error) throw new LauncherError(`could not start npm: ${result.error.message}`);
  if (result.status !== 0) throw new LauncherError(`npm could not fetch ${spec}.`);
  const reported = stdout.trim().split(/\r?\n/u).at(-1) ?? "";
  const file = cliInPath(reported, version);
  if (file === undefined) throw new LauncherError(`npm fetched ${spec}, but its ${CLI_BIN} command was not found.`);
  return file;
}

/**
 * Runs the `iterbar` command: finds the CLI (installed, else fetched) at this package's version and loads its command
 * module as if Node.js had been started on it, with the same arguments.
 */
export async function run(manifestUrl: URL): Promise<void> {
  const args = process.argv.slice(2);
  let file: string;
  try {
    const version = ownVersion(manifestUrl);
    file = installedCli(version, manifestUrl) ?? (await fetchCli(version));
  } catch (error) {
    if (error instanceof StoppedError) return;
    process.stderr.write(`${error instanceof LauncherError ? `iterbar: ${error.message}` : String(error instanceof Error ? error.message : error)}\n`);
    process.exitCode = 1;
    return;
  }
  process.argv = [process.argv[0] ?? process.execPath, file, ...args];
  await import(pathToFileURL(file).href);
}
