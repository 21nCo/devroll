// The command of a front-door package (`devroll`, `iterbar`, `diffpanel`). It runs the product's command line, its CLI
// package, at exactly the front door's version: the copy installed next to the front door, else the copy an earlier start
// fetched, else one npm fetches now into a folder of the user's own. The folder the command is run in decides nothing: a
// CLI in its node_modules, its npm settings and its programs are never used. The CLI is loaded into this same process, so
// it alone reads the terminal and stdin, gets every signal and sets the exit code. A front door depends on none of the
// CLI's packages, so importing it never installs them. Each front door bundles this file into its own dist, so only node:
// modules here.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants, homedir } from "node:os";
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
   * The packages below the CLI that do not work without their install script (a native module, say). npm runs the script
   * of these alone when it fetches the CLI.
   */
  readonly buildPackages?: readonly string[];
  /** Check a fresh install synchronously, or return the process that checks it so the launcher can wait for it. */
  readonly verifyInstall?: (cliFile: string, env: NodeJS.ProcessEnv) => ChildProcess | void;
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

/** The command file of the package at `dir`, when it is the CLI at exactly `version` and the file is there. */
function packageBin(config: LauncherConfig, version: string, dir: string): string | undefined {
  const real = realFolder(dir);
  if (real === undefined) return undefined;
  const manifest = readManifest(path.join(real, "package.json"), readFileSync);
  if (!isCli(config, manifest, version)) return undefined;
  const file = binFile(config, real, manifest);
  return file && statSync(file, { throwIfNoEntry: false })?.isFile() ? file : undefined;
}

/**
 * The node_modules folders that belong to the installation of the package at `packageDir`, nearest first: from its own up
 * to the outermost one it lies in. A node_modules further up belongs to something else. A package that lies in none (a
 * source checkout) has only its own.
 */
export function installFolders(packageDir: string, paths: PathApi = path): string[] {
  const { root } = paths.parse(packageDir);
  const segments = packageDir.slice(root.length).split(paths.sep).filter(Boolean);
  const outermost = segments.indexOf("node_modules");
  const folders = [paths.join(packageDir, "node_modules")];
  if (outermost < 0) return folders;
  for (let length = segments.length - 1; length > outermost; length -= 1) {
    const folder = paths.join(root, ...segments.slice(0, length));
    folders.push(segments[length - 1] === "node_modules" ? folder : paths.join(folder, "node_modules"));
  }
  return [...new Set(folders)];
}

/** The command file of the CLI installed next to the front door at `packageDir`, when it is exactly `version`. */
export function installedCli(config: LauncherConfig, version: string, packageDir: string): string | undefined {
  for (const folder of installFolders(packageDir)) {
    const file = packageBin(config, version, path.join(folder, config.cliPackage));
    if (file) return file;
  }
  return undefined;
}

/** The path as the disk has it, links and letter case included. What does not exist yet keeps the name given. */
function onDisk(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(onDisk(parent), path.basename(file));
  }
}

/** Whether the file or folder `file` is `folder` or lies in it. */
function isInside(folder: string, file: string): boolean {
  const relative = path.relative(onDisk(folder), onDisk(file));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The outermost enclosing Git checkout or npm package, or `folder` when neither exists. The home folder and its
 * ancestors are never treated as a project.
 */
export function projectFolder(folder: string, home: string): string | undefined {
  let project: string | undefined;
  for (let current = onDisk(folder); !isInside(current, home) && current !== path.dirname(current); current = path.dirname(current)) {
    if (project === undefined || existsSync(path.join(current, ".git")) || existsSync(path.join(current, "package.json"))) {
      project = current;
    }
  }
  return project;
}

/**
 * The PATH entries of `env` that no project supplies: full paths, in no node_modules folder (npx puts those first) and
 * not in `project`, the one the command is run in.
 */
export function userPath(env: NodeJS.ProcessEnv, project: string | undefined, platform: NodeJS.Platform = process.platform): string[] {
  const paths = platform === "win32" ? path.win32 : path.posix;
  // On Windows a path without a drive or a network share still depends on the current folder's drive.
  const full = platform === "win32" ? /^(?:[a-z]:[\\/]|[\\/]{2})/iu : /^\//u;
  return (env.PATH ?? env.Path ?? "").split(paths.delimiter).filter((entry) => full.test(entry)
    && !paths.normalize(entry).toLowerCase().split(paths.sep).includes("node_modules")
    && !(project !== undefined && isInside(project, entry)));
}

/**
 * The npm-cli.js to run as `node <npm-cli.js>`, so neither a shell nor a program found by name takes part: the npm on
 * the user's PATH (see userPath), else the one installed with the running Node.js.
 */
export function findNpmCli(options: {
  readonly env?: NodeJS.ProcessEnv;
  /** The project the command is run in, whose programs are not used. */
  readonly project?: string | undefined;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly exists?: (file: string) => boolean;
  readonly realpath?: (file: string) => string;
} = {}): string | undefined {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const realpath = options.realpath ?? realpathSync;
  const paths = platform === "win32" ? path.win32 : path.posix;
  const cliIn = (folder: string) => paths.join(folder, "node_modules", "npm", "bin", "npm-cli.js");
  const inProject = (file: string) => options.project !== undefined && isInside(options.project, file);
  for (const folder of userPath(options.env ?? process.env, options.project, platform)) {
    if (platform === "win32") {
      // npm.cmd is a shim for the npm-cli.js in its own folder's node_modules.
      if (!exists(paths.join(folder, "npm.cmd")) || !exists(cliIn(folder))) continue;
      const file = realpath(cliIn(folder));
      if (!inProject(file)) return file;
    } else if (exists(paths.join(folder, "npm"))) {
      // Elsewhere npm is a link to npm-cli.js. A version manager's own `npm` program is not one, and is passed over.
      const file = realpath(paths.join(folder, "npm"));
      if (paths.basename(file) === "npm-cli.js" && !inProject(file)) return file;
    }
  }
  const node = options.execPath ?? process.execPath;
  const bundled = cliIn(platform === "win32" ? paths.dirname(node) : paths.join(paths.dirname(node), "..", "lib"));
  if (!exists(bundled)) return undefined;
  // A project that supplies the Node.js running this command may supply its npm too.
  const file = realpath(bundled);
  return inProject(file) && !inProject(node) ? undefined : file;
}

/**
 * The environment npm fetches the CLI with. An npm that started this command has put the settings of the project's
 * .npmrc in npm_config_* variables and NODE_OPTIONS; they are left out. npm writes those names in lower case only, so the
 * user's own NPM_CONFIG_* variables still count (Windows does not tell them apart: there all of them are left out), and so
 * does the user's own .npmrc. The running Node.js comes first on PATH: a native module is built for the one found there.
 */
export function npmEnvironment(env: NodeJS.ProcessEnv, project: string | undefined, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const startedByNpm = ["npm_command", "npm_lifecycle_event", "npm_execpath", "npm_config_user_agent"].some((name) => env[name] !== undefined);
  const setting = platform === "win32" ? /^npm_config_/iu : /^npm_config_/u;
  const kept = Object.entries(env).filter(([name]) => !/^path$/iu.test(name)
    && !(startedByNpm && (setting.test(name) || name.toUpperCase() === "NODE_OPTIONS")));
  const folders = [path.dirname(process.execPath), ...userPath(env, project, platform)];
  return { ...Object.fromEntries(kept), PATH: folders.join(platform === "win32" ? ";" : ":") };
}

/**
 * The user's folder for fetched command lines: `devroll/cli` in the platform's folder for a user's application data. An
 * XDG_DATA_HOME in the project the command is run in does not count: what lies there came with the project.
 */
export function dataFolder(env: NodeJS.ProcessEnv, home: string, project: string | undefined, platform: NodeJS.Platform = process.platform): string {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const configured = platform === "win32" ? env.LOCALAPPDATA : env.XDG_DATA_HOME;
  if (configured && paths.isAbsolute(configured)) {
    const folder = paths.join(configured, "devroll", "cli");
    if (project === undefined || !isInside(project, folder)) return folder;
  }
  if (!paths.isAbsolute(home)) throw new LauncherError("could not find your home folder");
  return platform === "win32" ? paths.join(home, "AppData", "Local", "devroll", "cli") : paths.join(home, ".local", "share", "devroll", "cli");
}

/**
 * The name of the folder that holds a fetched version. A native module works only on the system, processor and Node.js
 * version it was built for, so a CLI that has one gets a folder for each.
 */
export const versionFolder = (config: LauncherConfig, version: string): string =>
  config.buildPackages?.length ? `${version}-${process.platform}-${process.arch}-${process.versions.modules}` : version;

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

/** Waits for npm or the install check to end, passing stop signals on to it. */
async function waitForChild(child: ChildProcess, command: string): Promise<ChildEnd> {
  let stoppedBy: NodeJS.Signals | undefined;
  const pass = (signal: NodeJS.Signals) => {
    stoppedBy ??= signal;
    // Windows console events reach the child too. Forwarding them with kill would terminate it abruptly.
    if (process.platform === "win32" && signal !== "SIGTERM") return;
    // Pass SIGHUP as SIGTERM so the child can shut down when the terminal hangs up.
    child.kill(signal === "SIGHUP" ? "SIGTERM" : signal);
  };
  for (const signal of STOP_SIGNALS) process.on(signal, pass);
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", (error) => reject(new LauncherError(`could not start ${command}: ${error.message}`)));
      child.once("close", (code, signal) => resolve({ code, signal, ...(stoppedBy ? { stoppedBy } : {}) }));
    });
  } finally {
    for (const signal of STOP_SIGNALS) process.off(signal, pass);
  }
}

/** The start of the name of a folder npm is fetching into. */
const FETCHING = ".fetch-";
/** How old such a folder is before it counts as left behind by a start that was killed. No fetch takes this long. */
const LEFT_BEHIND_MS = 24 * 60 * 60 * 1000;

/** Removes the folders that killed starts left in `folder`. Best effort: a later start tries again. */
function removeLeftBehind(folder: string): void {
  try {
    for (const name of readdirSync(folder)) {
      if (!name.startsWith(FETCHING)) continue;
      const entry = path.join(folder, name);
      const info = lstatSync(entry);
      if (info.isDirectory() && Date.now() - info.mtimeMs > LEFT_BEHIND_MS) rmSync(entry, { recursive: true, force: true });
    }
  } catch {
    // Another start is removing it, or it cannot be removed: the command does not need it gone.
  }
}

/** Stops unless `folder` and the folders between it and `devroll` belong to this user and no other user can change them. */
function requireOwn(folder: string, base: string): void {
  if (process.platform === "win32") return; // The application data folder is the user's own there.
  const user = process.geteuid?.();
  for (let current = folder; ; current = path.dirname(current)) {
    const info = statSync(current);
    if (info.uid !== user) throw new LauncherError(`${current} belongs to another user, so nothing is run from it. Remove it, or set XDG_DATA_HOME to a folder of your own.`);
    if ((info.mode & 0o022) !== 0) throw new LauncherError(`other users can change ${current}, so nothing is run from it. Run: chmod go-w ${JSON.stringify(current)}`);
    if (current === base) return;
  }
}

/** The command file of the CLI in `folder`, as npm installs it there. */
const fetchedBin = (config: LauncherConfig, version: string, folder: string) =>
  packageBin(config, version, path.join(folder, "node_modules", config.cliPackage));

/** The CLI an earlier start fetched into `folder`, or undefined when none did. */
function fetchedCli(config: LauncherConfig, version: string, folder: string, base: string): string | undefined {
  if (!existsSync(folder)) return undefined;
  requireOwn(folder, base);
  const file = fetchedBin(config, version, folder);
  if (!file) throw new LauncherError(`the copy of ${config.cliPackage}@${version} in ${folder} is incomplete. Remove that folder and run the command again.`);
  return file;
}

/** What npm is run with to fetch the CLI into the folder it is started in, and then to build the packages that need it. */
export function npmFetchArgs(config: LauncherConfig, version: string, folder: string): string[][] {
  // The folder is given as npm's project, so npm neither looks for a package.json further up nor reads another .npmrc.
  // --prefer-online with --no-prefer-offline (which a prefer-offline setting would otherwise win over) makes npm check
  // the registry's metadata, so a version published after npm last cached the package's metadata is found.
  // The CLI is named although package.json lists it: on Windows, npm 10 takes a nameless install with --prefix for a
  // global one of the folder itself, and fails. --no-save leaves package.json as it is.
  const common = [`--prefix=${folder}`, "--global=false", "--no-audit", "--no-fund", "--no-update-notifier"];
  const commands = [["install", ...common, "--ignore-scripts", "--omit=dev", "--include=prod", "--include=optional",
    "--no-package-lock", "--no-save", "--prefer-online", "--no-prefer-offline", `${config.cliPackage}@${version}`]];
  if (config.buildPackages?.length) commands.push(["rebuild", ...common, "--ignore-scripts=false", ...config.buildPackages]);
  return commands;
}

/** How to install the CLI without this launcher. Its command has the front door's name, so a global front door must go first. */
function installHint(config: LauncherConfig, version: string, frontDoor: unknown): string {
  let install = `npm install --global ${config.cliPackage}@${version}`;
  if (config.buildPackages?.length) {
    const packages = config.buildPackages;
    install += ` --ignore-scripts, then npm rebuild --global --ignore-scripts=false --allow-scripts=${packages.join(",")} ${packages.join(" ")}`;
  }
  return process.env.npm_command === "exec" || typeof frontDoor !== "string" ? install
    : `${install} (after npm uninstall --global ${frontDoor}, if you installed that globally)`;
}

/**
 * Has npm fetch the CLI into a new folder beside `folder`, then gives it its name in one step, so another start sees
 * either no copy or a complete one. Returns the command file, or how npm ended when it did not succeed.
 */
async function fetchCli(config: LauncherConfig, version: string, folder: string, base: string, project: string | undefined, hint: string): Promise<string | ChildEnd> {
  const spec = `${config.cliPackage}@${version}`;
  const npmCli = findNpmCli({ project });
  if (npmCli === undefined) throw new LauncherError(`could not find npm to fetch ${spec}. Install it yourself: ${hint}`);
  const parent = path.dirname(folder);
  let staging: string;
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    requireOwn(parent, base);
    staging = realpathSync(mkdtempSync(path.join(parent, `${FETCHING}${version}-`)));
  } catch (error) {
    if (error instanceof LauncherError) throw error;
    throw new LauncherError(`could not prepare ${parent} for ${spec}: ${(error as Error).message}. Install it yourself: ${hint}`);
  }
  try {
    const manifest = {
      private: true,
      dependencies: { [config.cliPackage]: version },
      allowScripts: config.buildPackages?.length
        ? Object.fromEntries(config.buildPackages.map((name) => [name, true]))
        : undefined,
    };
    writeFileSync(path.join(staging, "package.json"), `${JSON.stringify(manifest)}\n`);
    const env = npmEnvironment(process.env, project);
    if (process.stderr.isTTY) process.stderr.write(`${config.cliBin}: fetching ${spec} (first run of this version)\n`);
    for (const args of npmFetchArgs(config, version, staging)) {
      // npm's report on what it added is not the command's output; its errors are shown.
      const end = await waitForChild(spawn(process.execPath, [npmCli, ...args], { cwd: staging, stdio: ["ignore", "ignore", "inherit"], env }), "npm");
      if (end.stoppedBy) return end;
      if (end.code !== 0) {
        process.stderr.write(`${config.cliBin}: npm could not fetch ${spec}; its message is above. Run the command again when npm works, or install it yourself: ${hint}\n`);
        return end;
      }
    }
    const stagedCommand = fetchedBin(config, version, staging);
    if (!stagedCommand) throw new LauncherError(`npm did not install the command of ${spec}. Install it yourself: ${hint}`);
    try {
      const check = config.verifyInstall?.(stagedCommand, env);
      if (check) {
        const end = await waitForChild(check, "the install check");
        if (end.stoppedBy) return end;
        if (end.code !== 0) throw new Error(`the install check exited with ${end.signal ?? `status ${end.code}`}`);
      }
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new LauncherError(`npm installed ${spec}, but verification failed: ${cause}. Run the command again or install it yourself: ${hint}`);
    }
    try {
      renameSync(staging, folder);
    } catch (error) {
      // Another start of the same version was faster: use its copy.
      if (!existsSync(folder)) throw new LauncherError(`could not keep ${spec} in ${folder}: ${(error as Error).message}`);
    }
    return fetchedCli(config, version, folder, base)!;
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      // Still in use (Windows): a later start removes it.
    }
  }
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
 * Runs the front door's command: the CLI at the version in the front door's manifest at `manifestUrl`, loaded as if
 * Node.js had been started on it with the same arguments.
 */
export async function run(config: LauncherConfig, manifestUrl: URL): Promise<void> {
  const args = process.argv.slice(2);
  try {
    const version = ownVersion(config, manifestUrl);
    const manifestFile = fileURLToPath(manifestUrl);
    const caller = callerFolder(config.cliBin);
    let file: string | ChildEnd | undefined = installedCli(config, version, path.dirname(manifestFile));
    if (file === undefined) {
      const home = homedir();
      const project = projectFolder(process.cwd(), home);
      const root = dataFolder(process.env, home, project);
      const folder = path.join(root, config.cliPackage, versionFolder(config, version));
      if (project !== undefined && isInside(project, folder)) throw new LauncherError(`${folder} lies in the project you are in, so nothing is run from it. Run the command in another folder.`);
      const base = path.dirname(root);
      file = fetchedCli(config, version, folder, base)
        ?? await fetchCli(config, version, folder, base, project, installHint(config, version, readManifest(manifestFile, readFileSync)?.name));
      removeLeftBehind(path.dirname(folder));
    }
    if (typeof file !== "string") {
      exitLike(file);
      return;
    }
    // npx starts the command in a workspace package's own folder: back to the folder it was run from.
    process.chdir(caller);
    process.argv = [process.argv[0] ?? process.execPath, file, ...args];
    await import(pathToFileURL(file).href);
  } catch (error) {
    process.stderr.write(`${error instanceof LauncherError ? `${config.cliBin}: ${error.message}` : String(error instanceof Error ? error.message : error)}\n`);
    process.exitCode = 1;
  }
}

/** The command of a front door: `run(new URL("../package.json", import.meta.url))` from its bin. */
export function createLauncher(config: LauncherConfig): { readonly run: (manifestUrl: URL) => Promise<void> } {
  return { run: (manifestUrl) => run(config, manifestUrl) };
}
