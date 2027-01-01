import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, type ExecFileOptions } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, readlink, realpath, stat } from "node:fs/promises";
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

/** The working directory, unless it was removed. */
function workingFolder(): string[] {
  try { return [process.cwd()]; } catch { return []; }
}

/**
 * The folders this process was started in. `npx` puts that project's programs on PATH, whatever project it then works on.
 * A host may change its directory before it loads this module; the shell's PWD and npm's INIT_CWD still name the first one.
 */
const startFolders = [...workingFolder(), ...[process.env.PWD ?? "", process.env.INIT_CWD ?? ""].filter((folder) => path.isAbsolute(folder))];
/** The projects this process has worked on. `devroll mcp` and `--config` reach projects outside the working directory. */
const projectFolders = new Set<string>();
/** The folders that count as projects only while one call runs. */
const callFolders = new AsyncLocalStorage<readonly string[]>();

/** From now on, take no installed program from the project that holds this folder. */
export function noteProjectFolder(folder: string): void { projectFolders.add(path.resolve(folder)); }

/** While the call runs, take no installed program from the projects that hold these folders. */
export async function withProjectFolders<T>(folders: readonly string[], call: () => Promise<T>): Promise<T> {
  return await callFolders.run([...callFolders.getStore() ?? [], ...folders], call);
}

/** Every project that must not supply a program now, by its real path. */
export async function hostProjects(cwd?: string): Promise<string[]> {
  const folders = new Set([...startFolders, ...workingFolder(), ...projectFolders, ...callFolders.getStore() ?? [], ...(cwd === undefined ? [] : [cwd])]);
  return (await Promise.all([...folders].map(enclosingProject))).filter((project) => project !== undefined);
}

/** The name an environment gives the search path. Windows ignores its case, but a copied environment does not. */
const searchPathKey = (env: NodeJS.ProcessEnv): string =>
  process.platform === "win32" ? Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH" : "PATH";

/** Read PATH from a copied environment, where Windows variable names become case-sensitive. */
export const searchPathValue = (env: NodeJS.ProcessEnv): string | undefined => env[searchPathKey(env)];

const inside = (file: string, folders: readonly string[]): boolean => folders.some((folder) => file === folder || file.startsWith(`${folder}${path.sep}`));
const inNodeModules = (file: string): boolean => /(^|[\\/])node_modules([\\/]|$)/i.test(file);

/**
 * Every place the system passes on the way to a file, link by link, and at the end the real file. Folders have the name
 * the disk gives them, because a disk that ignores letter case accepts others too. Fails when there is no file.
 */
export async function placesOf(file: string): Promise<string[]> {
  const places: string[] = [];
  const steps = (place: string): string[] => place.slice(path.parse(place).root.length).split(path.sep === "\\" ? /[\\/]/ : "/");
  const waiting = steps(file);
  let current = path.parse(file).root;
  for (let links = 0; waiting.length > 0;) {
    const step = waiting.shift()!;
    const place = path.join(current, step); // `current` holds no link, so `..` leads where the system goes.
    const real = await realpath(place);
    const target = real === place || step === ".." ? undefined : await readlink(place).catch(() => undefined);
    if (target === undefined) { places.push(current = real); continue; }
    places.push(place);
    if ((links += 1) > 40) throw new Error(`${file} leads through too many links.`);
    if (path.isAbsolute(target)) current = path.parse(target).root;
    waiting.unshift(...steps(target));
  }
  return [...places, await realpath(file)];
}

/** The PATH folders a project cannot fill: absolute ones, outside every project, and no `node_modules` folder of any package. */
async function hostFolders(env: NodeJS.ProcessEnv, projects: readonly string[]): Promise<string[]> {
  const folders = [...new Set((searchPathValue(env) ?? "").split(path.delimiter))].filter((folder) => path.isAbsolute(folder));
  // A folder that does not exist holds no program.
  const places = await Promise.all(folders.map(async (folder) => await placesOf(folder).catch(() => undefined)));
  return folders.filter((_folder, index) => places[index]?.every((place) => !inside(place, projects) && !inNodeModules(place)));
}

/**
 * Whether a program found in `folder` really lies outside every project. No link on the way to it may lead through one,
 * because the project could change where that link goes. Of programs in a `node_modules` folder only those of
 * `npm install --global` count, which npm links from `bin` beside `lib`.
 */
async function isInstalled(file: string, folder: string, projects: readonly string[]): Promise<boolean> {
  const global = [path.join(path.dirname(await realpath(folder)), "lib", "node_modules")];
  return (await placesOf(file)).every((place) => !inside(place, projects) && (!inNodeModules(place) || inside(place, global)));
}

async function findIn(folders: readonly string[], name: string, projects: readonly string[]): Promise<string | undefined> {
  for (const folder of folders) {
    const file = path.join(folder, process.platform === "win32" ? `${name}.exe` : name);
    if (await access(file, constants.X_OK).then(async () => (await stat(file)).isFile() && await isInstalled(file, folder, projects)).catch(() => false)) return file;
  }
  return undefined;
}

/** An installed program by its full path, from PATH without the project's own folders, then from `more`. */
export async function findHostProgram(name: string, env: NodeJS.ProcessEnv = process.env, more: string[] = []): Promise<string | undefined> {
  const projects = await hostProjects();
  return await findIn([...await hostFolders(env, projects), ...more], name, projects);
}

const withSearchPath = (env: NodeJS.ProcessEnv, folders: string[]): NodeJS.ProcessEnv => ({ ...env, [searchPathKey(env)]: folders.join(path.delimiter) });

/** The environment with a PATH that leaves out the project's own folders, for a process that looks programs up later. */
export async function hostEnvironment(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  return withSearchPath(env, await hostFolders(env, await hostProjects()));
}

/** The file and environment to start an installed program with. The PATH it receives also leaves out the project's own folders. */
export async function hostProgram(name: string, env: NodeJS.ProcessEnv = process.env, cwd?: string): Promise<{ file: string; env: NodeJS.ProcessEnv }> {
  const projects = await hostProjects(cwd);
  const folders = await hostFolders(env, projects);
  const file = await findIn(folders, name, projects);
  if (file === undefined) throw Object.assign(new Error(`${name} was not found in a PATH folder outside this project.`), { code: "ENOENT" });
  return { file, env: withSearchPath(env, folders) };
}

export type HostProgramRunner = (name: string, args: readonly string[], options: ExecFileOptions & { cwd?: string }) => Promise<{ stdout: string; stderr: string }>;

/** Run an installed program such as git or docker. */
export const runHostProgram: HostProgramRunner = async (name, args, options) => {
  const host = await hostProgram(name, options.env, options.cwd);
  return await execFileAsync(host.file, args, { ...options, env: host.env, encoding: "utf8" });
};
