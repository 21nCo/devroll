// The `iterbar` command of this package. It runs the Iterbar command line, @iterbar/cli, at exactly this package's
// version: the copy installed next to this package when there is one, or else the one npm fetches (as
// `npm exec --package=@iterbar/cli@<version>` would). The CLI is then loaded into this same process, so it alone reads
// the terminal and stdin (the MCP server talks over them), gets every signal and sets the exit code. This package
// depends on none of the CLI's packages, so `import ... from "iterbar"` never installs them. Only node: modules here.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
 * Whether the npx folder `folder` holds the registry's copy of the CLI at `version`, as `npm exec
 * --package=@iterbar/cli@<version>` installs it: npx records a registry request (a version or range, never a path, URL,
 * git or alias spec) in its package.json, and its lockfile resolves the package to the registry's tarball of this
 * version (`…/@iterbar/cli/-/cli-<version>.tgz`, from a mirror too). A copy npx installed from a tarball or folder,
 * even one declaring the same name and version, is not it.
 */
function registryCopy(folder: string, version: string, readFile: ReadFile): boolean {
  const request = (readManifest(path.join(folder, "package.json"), readFile) as { dependencies?: Record<string, unknown> } | undefined)?.dependencies?.[CLI_PACKAGE];
  if (typeof request !== "string" || /[:/\\]/u.test(request) || request.startsWith(".")) return false;
  const lock = readManifest(path.join(folder, "node_modules", ".package-lock.json"), readFile) as { packages?: Record<string, { resolved?: unknown }> } | undefined;
  const resolved = lock?.packages?.[`node_modules/${CLI_PACKAGE}`]?.resolved;
  if (typeof resolved !== "string" || !/^https?:\/\//u.test(resolved)) return false;
  try {
    return new URL(resolved).pathname.endsWith(`/${CLI_PACKAGE}/-/${CLI_PACKAGE.split("/").at(-1)}-${version}.tgz`);
  } catch {
    return false;
  }
}

/**
 * The command file of the registry's CLI at `version` in npm's npx cache (`<cache>/_npx/<id>/node_modules/@iterbar/cli`,
 * where `npm exec` installs what it fetches), the most recently installed copy when there are several; undefined when
 * there is none.
 */
export function cliInNpxCache(cacheDir: string, version: string, fs: { readonly readdir?: (dir: string) => string[]; readonly readFile?: ReadFile; readonly mtime?: (file: string) => number; readonly exists?: (file: string) => boolean } = {}): string | undefined {
  const readdir = fs.readdir ?? ((dir: string) => readdirSync(dir));
  const readFile = fs.readFile ?? readFileSync;
  const mtime = fs.mtime ?? ((file: string) => statSync(file).mtimeMs);
  const exists = fs.exists ?? existsSync;
  const npx = path.join(cacheDir, "_npx");
  let entries: string[];
  try {
    entries = readdir(npx);
  } catch {
    return undefined;
  }
  let best: { file: string; time: number } | undefined;
  for (const entry of entries) {
    const folder = path.join(npx, entry);
    const packageDir = path.join(folder, "node_modules", ...CLI_PACKAGE.split("/"));
    const manifestFile = path.join(packageDir, "package.json");
    const manifest = readManifest(manifestFile, readFile);
    if (!isCli(manifest, version) || !registryCopy(folder, version, readFile)) continue;
    const file = binFile(packageDir, manifest);
    if (file === undefined || !exists(file)) continue;
    let time = 0;
    try {
      time = mtime(manifestFile);
    } catch {
      // Unknown: oldest.
    }
    if (best === undefined || time > best.time) best = { file, time };
  }
  return best?.file;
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
 * The npm arguments that install the CLI at `version` into npm's npx cache. `--prefer-online` with `--no-prefer-offline`
 * (which a prefer-offline setting in an .npmrc or the environment would otherwise win over) makes npm check the
 * registry's metadata every time, so a version published after npm last cached the package's metadata is always found.
 * npm's offline mode is left alone: then the fetch fails with the launcher's message.
 *
 * The command npm then runs is a no-op builtin of a shell named here by its absolute path (`:` in /bin/sh; `rem` in
 * cmd.exe on Windows): no program is looked up on npm's PATH, which starts with the project's node_modules/.bin, where
 * any dependency can link a `node`, even with install scripts off; and nothing it prints is read. `undefined` on Windows
 * when no cmd.exe is known by path.
 */
export function npmFetchArgs(version: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const fetch = ["exec", "--yes", "--prefer-online", "--no-prefer-offline", `--package=${CLI_PACKAGE}@${version}`];
  if (platform !== "win32") return [...fetch, "--script-shell=/bin/sh", "--call", ":"];
  const shell = windowsShell(env);
  return shell === undefined ? undefined : [...fetch, `--script-shell=${shell}`, "--call", "rem"];
}

/** Windows' cmd.exe by absolute path: ComSpec, else System32 under the Windows folder; `undefined` if neither is. */
export function windowsShell(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const comSpec = env.ComSpec ?? env.COMSPEC;
  if (comSpec && path.win32.isAbsolute(comSpec)) return comSpec;
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR;
  return root && path.win32.isAbsolute(root) ? path.win32.join(root, "System32", "cmd.exe") : undefined;
}

/**
 * The npm arguments that print npm's cache folder, whose `_npx` folder holds what `npm exec` installs. `npm config`
 * refuses to run inside an npm workspace member unless told it is not about workspaces.
 */
export const NPM_CACHE_ARGS: readonly string[] = ["config", "get", "cache", "--workspaces=false"];

/** Thrown with the message the command prints before it exits with status 1. */
export class LauncherError extends Error {}

/** Thrown once a stop signal has been raised again on this process: nothing is left to print. */
class StoppedError extends Error {}

/** The signals that stop the launcher; while npm fetches the CLI, each is passed on to npm first. */
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Runs npm with stdout collected and stderr shown. A stop signal while it runs stops npm too, and then this process, as
 * the signal would have.
 */
async function runNpm(command: string, argv: string[]): Promise<{ status: number | null; stdout: string; error?: Error }> {
  const child = spawn(command, argv, { stdio: ["ignore", "pipe", "inherit"] });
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
  }
  if (stoppedBy !== undefined) {
    // With its handler gone, the signal ends this process as it would have without the fetch.
    process.kill(process.pid, stoppedBy);
    throw new StoppedError();
  }
  return { ...result, stdout };
}

/**
 * The command file of the CLI at `version`, fetched by npm into its npx cache and found there. npm's messages go to
 * stderr and its stdout is collected, so nothing reaches an MCP client before the server starts. npm runs in the caller's folder, so the
 * project's npm config (registry, scoped registries, auth, proxy, CA) applies exactly as it does to npx. (An MCP entry
 * that runs this command by path sets the project as the server's working folder, as `iterbar init` writes it.)
 */
export async function fetchCli(version: string): Promise<string> {
  const npmCli = findNpmCli();
  const spec = `${CLI_PACKAGE}@${version}`;
  if (npmCli === undefined && process.platform === "win32") throw new LauncherError(`could not find npm. Run npx ${spec} instead.`);
  // Without npm_execpath on macOS and Linux, `npm` from PATH is an executable script, started without a shell.
  const npm = (args: string[]): [string, string[]] => (npmCli ? [process.execPath, [npmCli, ...args]] : ["npm", args]);
  const args = npmFetchArgs(version);
  if (args === undefined) throw new LauncherError(`could not find cmd.exe (ComSpec and SystemRoot are unset). Run npx ${spec} instead.`);
  const result = await runNpm(...npm(args));
  if (result.error) throw new LauncherError(`could not start npm: ${result.error.message}`);
  if (result.status !== 0) {
    throw new LauncherError(`npm could not fetch ${spec} from the registry (offline?). The iterbar command fetches the CLI `
      + `on first use; to run without the registry, install it in the project: npm install --save-dev ${spec}`);
  }
  // npm's own output, so in its encoding (UTF-8) whatever the shell's code page.
  const cache = await runNpm(...npm([...NPM_CACHE_ARGS]));
  const cacheDir = cache.status === 0 ? cache.stdout.trim().split(/\r?\n/u).at(-1)?.trim() : undefined;
  if (!cacheDir) throw new LauncherError(`npm fetched ${spec}, but did not say where its cache is (npm config get cache).`);
  const file = cliInNpxCache(cacheDir, version);
  // npm takes a copy already in the project's tree for the request, even one nested under another package, and then
  // installs nothing in its npx cache.
  if (file === undefined) {
    throw new LauncherError(`npm found ${spec}, but not in its npx cache (a copy nested in this project's `
      + `node_modules does that). Install it in the project with: npm install --save-dev ${spec}`);
  }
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
    // The copy installed next to this package, else one the caller's project has (this package may be installed
    // globally), else the registry's.
    file = installedCli(version, manifestUrl) ?? installedCli(version, pathToFileURL(path.join(process.cwd(), "package.json"))) ?? (await fetchCli(version));
  } catch (error) {
    if (error instanceof StoppedError) return;
    process.stderr.write(`${error instanceof LauncherError ? `iterbar: ${error.message}` : String(error instanceof Error ? error.message : error)}\n`);
    process.exitCode = 1;
    return;
  }
  process.argv = [process.argv[0] ?? process.execPath, file, ...args];
  await import(pathToFileURL(file).href);
}
