import { execFile, type ExecFileOptions } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, open, realpath, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const paths = () => process.platform === "win32" ? win32 : posix;
const MAX_SETTINGS_BYTES = 1024 * 1024;
type ProgramName = "git" | "open" | "xdg-open" | "rundll32.exe";

const notFound = (name: ProgramName) => Object.assign(new Error(name === "git"
  ? "Git was not found. Install Git and add its installation directory to PATH."
  : `${name} was not found in a PATH folder outside this project.`), { code: "ENOENT" });

function contains(folder: string, candidate: string, path = paths()): boolean {
  const relative = path.relative(folder, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** The core.worktree values in a Git settings file. Git reads no included files for this setting. */
function workTreesIn(text: string): string[] {
  const token = /\[([^\]"[\\]*)(?:(?:"(?:\\.|[^"\\])*"\s*)?\]|.*)|[#;].*|([a-z][a-z\d-]*)[ \t]*(?:=((?:\\(?:\r?\n|.)|"(?:\\(?:\r?\n|.)|[^"\\\n])*"|[^"\\#;\n])*))?/gi;
  const any = /worktree[ \t]*=/i.test(text) && /\r(?!\n)|[\0\u2028\u2029]/.test(text) ? ["/"] : []; // Not plain: it could name any folder.
  let section = "";
  return any.concat([...text.matchAll(token)].flatMap(([match, head, key, raw = ""]) => {
    if (head !== undefined) section = match.toLowerCase();
    const value = raw.replace(/^[ \t\r\n]+|(?<![ \t\r\n])[ \t\r\n]+$|\0[^]*/g, ""); // Git trims no other kinds of space, and stops at a NUL.
    return section !== "[core]" || key?.toLowerCase() !== "worktree" || !value ? [] : /^[ \t]*\\\r?\n|\\\r?\n[ \t\r]*$/.test(raw) ? "/" : value.replace(/\\\r?\n|\\(.)|"/g, (_part, letter?: string) => ({ n: "\n", t: "\t", b: "\b" })[letter!] ?? letter ?? "");
  }));
}

/** The projects a folder belongs to: the checkout around it, else the folder itself, and the work trees set for Git. */
async function projectsAround(folder: string, gitDir?: string, workTree?: string, path = paths()): Promise<string[]> {
  const resolved = async (value: string) => await realpath(value).catch(() => path.resolve(value));
  const start = await resolved(folder);
  // Git follows links before "..", and reads a Windows path without a drive letter on the drive it works on.
  const from = (base: string, value: string) => !path.isAbsolute(value) ? `${base}${path.sep}${value}`
    : path.parse(value).root.length === 1 ? path.parse(start).root.slice(0, -1) + value : value;
  const projects: string[] = [];
  const add = (folders: string[]) => projects.push(...folders);
  const read = async (file: string) => {
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined); // A pipe must not wait.
    const size = await handle?.stat().then((info) => info.isFile() ? info.size : 0, () => 0) ?? 0;
    if (size > MAX_SETTINGS_BYTES) add([path.parse(start).root]); // They could name any folder.
    const text = size > 0 && size <= MAX_SETTINGS_BYTES ? await handle!.readFile("utf8").catch(() => "") : "";
    await handle?.close();
    return text;
  };
  // A worktree keeps its settings with the repository it belongs to. Relative values start at its own folder.
  const settingsOf = async (entry: string) => {
    const link = /^gitdir: ([^\r\n]+)/.exec(await read(entry))?.[1];
    const dir = link ? from(path.dirname(entry), link) : entry;
    const shared = (await read(from(dir, "commondir"))).replace(/(?<![\r\n])[\r\n]+$/, "");
    const texts = await Promise.all([read(from(shared ? from(dir, shared) : dir, "config")), read(from(dir, "config.worktree"))]);
    return await Promise.all(texts.flatMap(workTreesIn).map((value) => resolved(from(dir, value))));
  };
  // Git needs no .git entry in a work tree that is named for it.
  add([...workTree ? [await resolved(from(start, workTree))] : [], ...gitDir ? await settingsOf(from(start, gitDir)) : []]);
  let unfinished: string | undefined;
  for (let dir = start, last = ""; dir !== last; last = dir, dir = path.dirname(dir)) {
    const entry = path.join(dir, ".git");
    const marker = await stat(entry).catch(() => undefined);
    const [head, ...parts] = await Promise.all(["HEAD", "refs", "commondir"].map((name) => lstat(path.join(dir, name)).catch(() => undefined)));
    if (head && parts.some(Boolean)) add(await settingsOf(dir)); // It may be a repository itself.
    // Git passes over a .git folder without HEAD, which may be a link to a branch that has no commit yet.
    if (marker?.isFile() || (marker?.isDirectory() && await lstat(path.join(entry, "HEAD")).catch(() => undefined))) {
      add([dir, ...await settingsOf(entry)]);
      return projects;
    }
    if (marker?.isDirectory()) unfinished ??= dir;
  }
  return [...projects, unfinished ?? start];
}

// npm may start the CLI in a workspace package before the launcher restores the caller's cwd.
const start = process.cwd();
const caller = process.env.DIFFPANEL_LAUNCHER_CWD || start;
const callerProjects = () => projectsAround(caller, process.env.GIT_DIR, process.env.GIT_WORK_TREE);
const startupProjects = Promise.all([callerProjects(), ...(caller === start ? [] : [projectsAround(start)])]);

export async function hostProgram(name: ProgramName, env: NodeJS.ProcessEnv = process.env, cwd?: string): Promise<{ file: string; env: NodeJS.ProcessEnv }> {
  const path = paths(), windows = path === win32;
  const variable = (key: string) => env[windows ? Object.keys(env).sort().find((other) => other.toUpperCase() === key) ?? key : key];
  // Without an operation folder, look at the start folders again: a checkout may be there by now, or a link may have moved.
  const projects = [...(await startupProjects).flat(), ...cwd === undefined
    ? [...await callerProjects(), ...await projectsAround(process.cwd())]
    : await projectsAround(cwd, variable("GIT_DIR"), variable("GIT_WORK_TREE"), path)];
  const inNodeModules = (candidate: string) => (windows ? /(^|[\\/])node_modules([\\/]|$)/i : /(^|\/)node_modules(\/|$)/).test(candidate);
  const eligible = (candidate: string) => !inNodeModules(candidate)
    && !projects.some((project) => contains(project, candidate, path));
  // Windows allows a semicolon inside a quoted part of an entry.
  for (const entry of variable("PATH")?.match(windows ? /(?:"[^"]*"|[^;])+/g : /[^:]+/g) ?? []) {
    const directory = windows ? entry.replace(/"([^"]*)"/g, "$1") : entry;
    if (!path.isAbsolute(directory) || (windows && path.parse(directory).root.length === 1) || inNodeModules(directory)) continue;
    try {
      const resolvedDirectory = await realpath(directory);
      const file = path.join(resolvedDirectory, windows && name === "git" ? "git.exe" : name);
      const target = await realpath(file);
      if (!eligible(resolvedDirectory) || !eligible(target) || !(await stat(target)).isFile()) continue;
      await access(target, constants.X_OK);
      // Some linked programs select their behavior by the name used to invoke them.
      return { file, env };
    } catch { /* Unavailable entries do not stop PATH search. */ }
  }
  throw notFound(name);
}

export async function runHostProgram(name: ProgramName, args: readonly string[], options: ExecFileOptions & { cwd?: string }): Promise<{ stdout: string; stderr: string }> {
  const { file, env } = await hostProgram(name, options.env, options.cwd);
  return await exec(file, args, { ...options, env, encoding: "utf8" }).catch(async (error: NodeJS.ErrnoException) => {
    // A missing working folder and a missing interpreter both fail to start with ENOENT.
    throw error.code === "ENOENT" && await stat(options.cwd ?? ".").catch(() => undefined) ? notFound(name) : error;
  });
}
