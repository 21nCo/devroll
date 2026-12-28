import { access, lstat, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

/** A configured harness executable: an absolute path or a bare command name. */
export function harnessExecutable(configured: string): string {
  if (!path.isAbsolute(configured) && /[\\/]/.test(configured)) throw new Error("harness.executable must be an absolute path or a bare command name, never a relative path.");
  return configured;
}

/** Where the code under review lies: the repository the review was started for, and the run's own copy of it. */
export interface ReviewLocations { repositoryRoot?: string | undefined; workspace?: string | undefined }

/**
 * The harness program for a review. It is refused when its absolute path, or the program its name finds, lies in the
 * repository under review, its workspace copy or the checkout that holds the working directory.
 */
export async function reviewHarnessExecutable(configured: string, locations: ReviewLocations, searchPath?: string): Promise<string> {
  const executable = harnessExecutable(configured);
  await assertProgramOutsideReview(executable, searchPath, locations);
  return executable;
}

async function assertProgramOutsideReview(command: string, searchPath: string | undefined, locations: ReviewLocations, subject?: string): Promise<void> {
  // Windows bare names are resolved to a trusted path instead.
  const program = path.isAbsolute(command) ? command : process.platform === "win32" ? undefined : await findProgram(command, searchPath);
  const canonical = program === undefined ? undefined : await realpath(program).catch(() => undefined);
  if (canonical !== undefined) await assertOutsideReview(canonical, locations, subject);
}

async function findProgram(name: string, searchPath: string | undefined): Promise<string | undefined> {
  for (const directory of searchPath?.split(path.delimiter) ?? []) {
    const candidate = path.join(directory, name);
    if (await access(candidate, constants.X_OK).then(async () => (await stat(candidate)).isFile()).catch(() => false)) return candidate;
  }
  return undefined;
}

/** Refuse a canonical program path inside the repository under review. */
export async function assertOutsideReview(executable: string, locations: ReviewLocations, subject = "harness.executable"): Promise<void> {
  if (isInside(await reviewRoots(locations), executable)) {
    throw new Error(`${subject} resolves to ${executable}, inside the repository under review, which may not supply the CLI.`);
  }
}

/** PATH without its relative entries and those inside the repository under review. */
export async function reviewSearchPath(searchPath: string | undefined, locations: ReviewLocations): Promise<string | undefined> {
  if (searchPath === undefined) return undefined;
  const roots = await reviewRoots(locations);
  const directories: string[] = [];
  for (const directory of searchPath.split(path.delimiter)) {
    if (path.isAbsolute(directory) && !isInside(roots, await realpath(directory).catch(() => directory))) directories.push(directory);
  }
  return directories.join(path.delimiter) || undefined;
}

function isInside(roots: string[], location: string): boolean {
  return roots.some(root => location === root || location.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`));
}

async function reviewRoots({ repositoryRoot, workspace }: ReviewLocations): Promise<string[]> {
  const roots: string[] = [];
  for (const directory of [repositoryRoot, workspace]) {
    if (directory === undefined) continue;
    const canonical = await realpath(directory).catch(() => path.resolve(directory));
    roots.push(await enclosingCheckout(canonical) ?? canonical);
  }
  // The working directory counts only as part of a checkout: a review can be started from / or a home folder, which hold
  // the installed programs.
  const current = await enclosingCheckout(await realpath(process.cwd()));
  if (current !== undefined) roots.push(current);
  return roots;
}

async function enclosingCheckout(directory: string): Promise<string | undefined> {
  for (let current = directory; ; current = path.dirname(current)) {
    if (await lstat(path.join(current, ".git")).catch(() => undefined)) return current;
    if (path.dirname(current) === current) return undefined;
  }
}

/** The environment with the search path under `PATH`. Windows ignores case in names, but a copied environment does not. */
export function hostEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform !== "win32" || environment.PATH !== undefined) return environment;
  const searchPath = Object.entries(environment).find(([name, value]) => value !== undefined && name.toUpperCase() === "PATH")?.[1];
  return searchPath === undefined ? environment : { ...environment, PATH: searchPath };
}

/**
 * The program and environment to start a command with in a directory. PATH leaves out the directory's checkout. On
 * Windows a bare name is resolved to a trusted absolute path first.
 */
export async function hostLaunch(command: string, environment: NodeJS.ProcessEnv, cwd: string): Promise<{ command: string; env: NodeJS.ProcessEnv }> {
  const locations = { workspace: await enclosingCheckout(await realpath(cwd).catch(() => cwd)) };
  const host = hostEnvironment(environment);
  const env = host.PATH === undefined ? host : { ...host, PATH: await reviewSearchPath(host.PATH, locations) };
  if (path.isAbsolute(command)) return { command, env };
  if (process.platform === "win32") return { command: await resolveTrustedExecutable(command, env.PATH ?? ""), env };
  await assertProgramOutsideReview(command, env.PATH, locations, command);
  return { command, env };
}

/** Resolve native host tooling; reject repository paths and POSIX world-writable entries. */
export async function resolveTrustedExecutable(name: string, searchPath = process.env.PATH ?? ""): Promise<string> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw new Error("Expected an executable name.");
  const windows = process.platform === "win32";
  // Native tools use .exe on Windows. Batch wrappers require a shell and are not accepted.
  const executableName = windows && !path.extname(name) ? `${name}.exe` : name;
  const cwd = await realpath(process.cwd());
  for (const directory of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(directory) || path.resolve(directory) === process.cwd()) continue;
    try {
      const canonicalDirectory = await realpath(directory);
      if (canonicalDirectory === cwd || canonicalDirectory.startsWith(`${cwd}${path.sep}`)) continue;
      const parent = await stat(canonicalDirectory);
      if (!parent.isDirectory() || !windows && (parent.mode & 0o002) !== 0) continue;
      const executable = await realpath(path.join(directory, executableName));
      if (executable === cwd || executable.startsWith(`${cwd}${path.sep}`)) continue;
      if (!await isTrustedLocation(canonicalDirectory) || !await isTrustedLocation(path.dirname(executable))) continue;
      const file = await stat(executable);
      if (!file.isFile() || !windows && (file.mode & 0o002) !== 0) continue;
      // Windows access control is governed by ACLs, not stat.mode executable/write bits.
      await access(executable, windows ? constants.F_OK : constants.X_OK);
      return executable;
    } catch { /* Try the next trusted directory. */ }
  }
  throw new Error(`No trusted executable found for ${name}.`);
}

/**
 * Whether a canonical directory can hold trusted host tooling: neither it nor any ancestor is POSIX world-writable or
 * contains Git metadata, so no repository and no other user can supply what runs from it.
 */
export async function isTrustedLocation(location: string): Promise<boolean> {
  const windows = process.platform === "win32";
  let ancestor = location;
  while (true) {
    const info = await stat(ancestor);
    if (!windows && (info.mode & 0o002) !== 0 || await lstat(path.join(ancestor, ".git")).catch(() => undefined)) return false;
    const next = path.dirname(ancestor);
    if (next === ancestor) return true;
    ancestor = next;
  }
}
