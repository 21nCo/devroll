import { access, lstat, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

/** A configured harness executable. A relative path would resolve inside the repository under review. */
export function harnessExecutable(configured: string): string {
  if (!path.isAbsolute(configured) && /[\\/]/.test(configured)) throw new Error("harness.executable must be an absolute path or a bare command name, never a relative path.");
  return configured;
}

/** Where the code under review lies: the repository the review was started for, and the run's own copy of it. */
export interface ReviewLocations { repositoryRoot?: string; workspace?: string }

/**
 * The harness program for a review. An absolute path is refused when it leads into the repository under review, its
 * workspace copy or the checkout that holds the working directory, because another commit could then replace the program
 * that runs with the credentials.
 */
export async function reviewHarnessExecutable(configured: string, locations: ReviewLocations): Promise<string> {
  const executable = harnessExecutable(configured);
  const canonical = path.isAbsolute(executable) ? await realpath(executable).catch(() => undefined) : undefined;
  if (canonical !== undefined) await assertOutsideReview(canonical, locations);
  return executable;
}

/** Refuse a canonical program path inside the repository under review. */
export async function assertOutsideReview(executable: string, { repositoryRoot, workspace }: ReviewLocations): Promise<void> {
  const roots: string[] = [];
  for (const directory of [repositoryRoot, workspace]) {
    if (directory === undefined) continue;
    const canonical = await realpath(directory);
    roots.push(await enclosingCheckout(canonical) ?? canonical);
  }
  // The working directory counts only as part of a checkout: a review can be started from / or a home folder, which hold
  // the installed programs.
  const current = await enclosingCheckout(await realpath(process.cwd()));
  if (current !== undefined) roots.push(current);
  for (const root of roots) {
    if (executable === root || executable.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)) {
      throw new Error(`harness.executable resolves to ${executable}, inside the repository under review, which may not supply the CLI.`);
    }
  }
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

/** PATH without its relative entries, which would be searched in the checkout a harness runs in. */
export function absoluteSearchPath(searchPath: string | undefined): string | undefined {
  return searchPath?.split(path.delimiter).filter((directory) => path.isAbsolute(directory)).join(path.delimiter) || undefined;
}

/**
 * The program to launch for a command. Windows looks for a bare name in the working directory before PATH, and that
 * directory can be the checkout under review, so there the name is resolved to a trusted absolute path first.
 */
export async function launchableCommand(command: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (process.platform !== "win32" || path.isAbsolute(command)) return command;
  return await resolveTrustedExecutable(command, hostEnvironment(env).PATH ?? "");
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
