import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { controlCharacter, printable } from "@designplane/core";
import { addPlugin, checkPluginFolder, homeRelativePath, pluginsRegistryFile, readPlugins, removePlugin, switchPluginOff } from "@designplane/core/node";
import { UsageError, type CommandResult } from "./shared.js";

/** Asks the person at the terminal; null when they stop the question. There is none where no person can answer. */
export type AskPerson = (question: string) => Promise<string | null>;

type TerminalInput = NodeJS.ReadableStream & { readonly isTTY?: boolean };
type TerminalOutput = NodeJS.WritableStream & { readonly isTTY?: boolean };

/** A question on this terminal, or null when the input or what the person sees is not a terminal. */
export function terminalQuestion(input: TerminalInput = process.stdin, output: TerminalOutput = process.stderr): AskPerson | null {
  if (input.isTTY !== true || output.isTTY !== true) return null;
  return (question) => new Promise((done) => {
    const lines = createInterface({ input, output, terminal: true });
    let answer: string | null = null;
    lines.once("SIGINT", () => lines.close());
    lines.once("close", () => done(answer));
    lines.question(question, (line) => {
      answer = line;
      lines.close();
    });
  });
}

export interface PluginCommandOptions {
  readonly projectRoot: string;
  /** The list of plugins; the user's own by default. */
  readonly file?: string;
}

export interface AddPluginOptions extends PluginCommandOptions {
  readonly folder: string;
  readonly cwd: string;
  readonly ask: AskPerson | null;
  /** Shows a line to the person before the question. */
  readonly show: (line: string) => void;
}

/** A path on a line of its own can hold any character a file name can. */
const shownPath = (path: string) => printable(homeRelativePath(path));
const others = (count: number) => (count === 1 ? "1 other project" : `${count} other projects`);

/**
 * `designplane plugin add`: checks the plugin, shows what it is and asks. Only a person's typed `yes` copies it and
 * switches it on for this project; no option answers in their place.
 */
export async function runPluginAdd(options: AddPluginOptions): Promise<CommandResult> {
  const { projectRoot, ask, show, file = pluginsRegistryFile() } = options;
  const checked = await checkPluginFolder(resolve(options.cwd, options.folder));
  const { plugin } = checked;
  if (ask === null) throw new Error("A person has to answer a question in a terminal before a plugin is added, and this is none. Nothing was added.");

  const known = (await readPlugins(file)).find(({ name }) => name === plugin.name);
  const elsewhere = known?.projects.filter((project) => project !== projectRoot).length ?? 0;
  show(`${plugin.title} ${plugin.version} (${plugin.name})`);
  show(plugin.note);
  show(`Places: ${plugin.places.map(({ title }) => title).join(", ")}`);
  show(`From: ${shownPath(checked.folder)}`);
  show(`For this project only: ${shownPath(projectRoot)}`);
  if (known) show(`It replaces the copy that is already there${elsewhere > 0 ? `, also for ${others(elsewhere)} it is on for` : ""}.`);
  if ((await ask("Add this plugin? Type yes to add it: "))?.trim() !== "yes") return { exitCode: 1, data: { added: false }, lines: ["Nothing was added."] };

  await addPlugin(checked, projectRoot, file);
  return {
    exitCode: 0,
    data: { added: true, name: plugin.name, version: plugin.version, places: plugin.places.map(({ id, title }) => ({ id, title })) },
    lines: [`${plugin.title} is on for this project. A later change to its folder counts only once you add it again.`],
  };
}

/** `designplane plugin off`: this project only. The copy stays for the others. */
export async function runPluginOff(name: string, { projectRoot, file }: PluginCommandOptions): Promise<CommandResult> {
  if (!await switchPluginOff(name, projectRoot, file)) throw new UsageError(`No plugin named ${JSON.stringify(name)} is on for this project. "designplane plugin list" shows those that are.`);
  return { exitCode: 0, data: { name, on: false }, lines: [`${name} is off for this project. Your pictures and comments stay.`] };
}

/** `designplane plugin remove`: the copy, for every project. */
export async function runPluginRemove(name: string, file?: string): Promise<CommandResult> {
  if (!await removePlugin(name, file)) throw new UsageError(`There is no plugin named ${JSON.stringify(name)}. "designplane plugin list" shows those there are.`);
  return { exitCode: 0, data: { name, removed: true }, lines: [`${name} is removed for every project. Your pictures and comments stay.`] };
}

/** `designplane plugin list`: what is on for this project, then what is only on for others. */
export async function runPluginList({ projectRoot, file }: PluginCommandOptions): Promise<CommandResult> {
  const plugins = (await readPlugins(file)).map(({ name, projects, read }) => ({
    name,
    on: projects.includes(projectRoot),
    ...(read.status === "ok"
      ? { title: read.plugin.title, version: read.plugin.version, places: read.plugin.places.map(({ title }) => title) }
      : { problem: read.status === "missing" ? "Its copy is not there any more. Add it again." : read.message }),
  })).sort((a, b) => Number(b.on) - Number(a.on));
  return {
    exitCode: 0,
    data: { plugins },
    lines: plugins.length === 0 ? ["No plugins yet. Add one with `designplane plugin add <folder>`."] : plugins.map((plugin) => {
      const what = "problem" in plugin ? plugin.problem : `${plugin.title} ${plugin.version}: ${plugin.places.join(", ")}`;
      return `${plugin.name}  ${plugin.on ? "on" : "off for this project"}  ${what}`;
    }),
  };
}

/** Runs a plugin command so that no message it fails with can move the cursor or break a line. */
export async function withPlainMessages(run: () => Promise<CommandResult>): Promise<CommandResult> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Error) || controlCharacter(error.message) === null) throw error;
    const message = printable(error.message);
    throw error instanceof UsageError ? new UsageError(message) : new Error(message, { cause: error });
  }
}
