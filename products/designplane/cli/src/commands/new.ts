import { execFile } from "node:child_process";
import { cp, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { packageVersion, templatesDirectory } from "../paths.js";
import { UsageError, type CommandResult } from "./shared.js";

/** The Iterbar release the templates are written against. */
export const TEMPLATE_ITERBAR_VERSION = "0.6.0";

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Files whose placeholders are filled in. */
const TEMPLATED_FILES = ["package.json", "index.html", "src/App.svelte", "src/App.tsx"];

export interface NewOptions {
  readonly name: string;
  /** Where to create the project. Defaults to `~/Designplane/<name>`. */
  readonly dir?: string;
  readonly react?: boolean;
  /** The user's home folder, for tests. */
  readonly home?: string;
  readonly cwd?: string;
  /** Runs `git init` in the new folder; false skips it. */
  readonly git?: boolean;
}

async function isEmptyOrMissing(directory: string): Promise<boolean> {
  try {
    return (await readdir(directory)).length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

function gitInit(directory: string): Promise<boolean> {
  return new Promise((done) => {
    execFile("git", ["init", "--quiet"], { cwd: directory, timeout: 15_000 }, (error) => done(!error));
  });
}

/**
 * `designplane new <name>`: copies a project template (Vite with Svelte 5, or React with `--react`, Tailwind 4, the
 * Twenty One Native typeface, the Designplane and Iterbar plugins, one sample frame) and runs `git init`. It installs
 * nothing: it prints the commands to run next.
 */
export async function runNew(options: NewOptions): Promise<CommandResult> {
  const { name } = options;
  if (!NAME_PATTERN.test(name)) {
    throw new UsageError(`${JSON.stringify(name)} is not a project name. Use lower-case letters, digits, hyphens, dots or underscores, starting with a letter or digit.`);
  }
  const directory = options.dir === undefined
    ? join(options.home ?? homedir(), "Designplane", name)
    : resolve(options.cwd ?? process.cwd(), options.dir);
  if (!(await isEmptyOrMissing(directory))) {
    throw new UsageError(`${directory} already exists and is not empty. Choose another name or pass --dir.`);
  }
  const framework = options.react ? "react" : "svelte";
  const template = join(templatesDirectory, framework);
  if (!(await stat(template).then((stats) => stats.isDirectory(), () => false))) {
    throw new Error(`The ${framework} template is missing from this installation (${template}).`);
  }

  await cp(template, directory, { recursive: true });
  // npm leaves .gitignore out of a packed package, so the template carries it under another name.
  await rename(join(directory, "_gitignore"), join(directory, ".gitignore"));
  const version = packageVersion();
  for (const file of TEMPLATED_FILES) {
    const path = join(directory, file);
    const text = await readFile(path, "utf8").catch(() => null);
    if (text === null) continue;
    await writeFile(path, text.replaceAll("__NAME__", name).replaceAll("__DESIGNPLANE_VERSION__", version).replaceAll("__ITERBAR_VERSION__", TEMPLATE_ITERBAR_VERSION));
  }
  const git = options.git === false ? false : await gitInit(directory);

  const next = [`cd ${directory}`, "npm install", "npx designplane dev"];
  return {
    exitCode: 0,
    data: { name, directory, framework, git, next },
    lines: [
      `Created ${name} in ${directory} (${framework === "react" ? "Vite + React" : "Vite + Svelte 5"}, Tailwind 4).`,
      ...(git ? [] : ["git init was not run; Designplane needs a Git repository for undo. Run `git init` in the folder."]),
      "",
      "Next:",
      ...next.map((command) => `  ${command}`),
    ],
  };
}
