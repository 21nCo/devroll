import { execFile, type ExecFileOptions } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * The project a folder belongs to: its outermost Git checkout, or the folder itself outside Git. The home folder
 * and the folders above it hold installed programs and are never a project, even when they are kept in Git.
 */
async function enclosingProject(folder: string): Promise<string | undefined> {
  const home = await realpath(homedir()).catch(() => homedir());
  const start = await realpath(folder).catch(() => path.resolve(folder));
  let project: string | undefined;
  for (let current = start; !`${home}${path.sep}`.startsWith(`${current}${path.sep}`) && path.dirname(current) !== current; current = path.dirname(current)) {
    if (current === start || await lstat(path.join(current, ".git")).catch(() => undefined)) project = current;
  }
  return project;
}

/** The folders of every project this process has worked on. `devroll mcp` and `--config` reach projects outside the working directory. */
const projectFolders = new Set<string>();

/** From now on, take no installed program from the project that holds this folder. */
export function noteProjectFolder(folder: string): void { projectFolders.add(path.resolve(folder)); }

/** The working directory, unless it was removed. */
function workingFolder(): string[] {
  try { return [process.cwd()]; } catch { return []; }
}

/** The name an environment gives the search path. Windows ignores its case, but a copied environment does not. */
const searchPathKey = (env: NodeJS.ProcessEnv): string =>
  process.platform === "win32" ? Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH" : "PATH";

/**
 * The PATH folders a project cannot fill: absolute ones, outside the projects of the working directory, of `cwd` and of
 * every noted folder, and never the `node_modules/.bin` that npm and npx put first.
 */
async function hostFolders(env: NodeJS.ProcessEnv, cwd: string | undefined): Promise<string[]> {
  const projects = await Promise.all([...workingFolder(), ...projectFolders, ...(cwd === undefined ? [] : [cwd])].map(enclosingProject));
  const inProject = (folder: string) => /(^|[\\/])node_modules[\\/]\.bin([\\/]|$)/.test(folder)
    || projects.some((project) => project !== undefined && (folder === project || folder.startsWith(`${project}${path.sep}`)));
  const folders: string[] = [];
  for (const folder of (env[searchPathKey(env)] ?? "").split(path.delimiter)) {
    if (path.isAbsolute(folder) && !inProject(path.resolve(folder)) && !inProject(await realpath(folder).catch(() => folder))) folders.push(folder);
  }
  return folders;
}

async function findIn(folders: string[], name: string): Promise<string | undefined> {
  for (const folder of folders) {
    const file = path.join(folder, process.platform === "win32" ? `${name}.exe` : name);
    if (await access(file, constants.X_OK).then(async () => (await stat(file)).isFile()).catch(() => false)) return file;
  }
  return undefined;
}

/** An installed program by its full path, from PATH without the project's own folders, then from `more`. */
export async function findHostProgram(name: string, env: NodeJS.ProcessEnv = process.env, more: string[] = []): Promise<string | undefined> {
  return await findIn([...await hostFolders(env, undefined), ...more], name);
}

const withSearchPath = (env: NodeJS.ProcessEnv, folders: string[]): NodeJS.ProcessEnv => ({ ...env, [searchPathKey(env)]: folders.join(path.delimiter) });

/** The environment with a PATH that leaves out the project's own folders, for a process that looks programs up later. */
export async function hostEnvironment(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  return withSearchPath(env, await hostFolders(env, undefined));
}

/** The file and environment to start an installed program with. The PATH it receives also leaves out the project's own folders. */
export async function hostProgram(name: string, env: NodeJS.ProcessEnv = process.env, cwd?: string): Promise<{ file: string; env: NodeJS.ProcessEnv }> {
  const folders = await hostFolders(env, cwd);
  const file = await findIn(folders, name);
  if (file === undefined) throw Object.assign(new Error(`${name} was not found in a PATH folder outside this project.`), { code: "ENOENT" });
  return { file, env: withSearchPath(env, folders) };
}

export type HostProgramRunner = (name: string, args: readonly string[], options: ExecFileOptions & { cwd?: string }) => Promise<{ stdout: string; stderr: string }>;

/** Run an installed program such as git or docker. */
export const runHostProgram: HostProgramRunner = async (name, args, options) => {
  const host = await hostProgram(name, options.env, options.cwd);
  return await execFileAsync(host.file, args, { ...options, env: host.env, encoding: "utf8" });
};
