import { randomBytes } from "node:crypto";
import { lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { printable } from "../plugins/messages.js";
import { readPluginPage } from "../plugins/page.js";
import { parsePluginFile, PLUGIN_FILE_NAME, type PluginFile, type PluginRead } from "../plugins/schema.js";
import { DesignplaneFileError, errnoCode } from "./errors.js";
import { readFileInside } from "./paths.js";
import { PLUGIN_LIMITS, readPluginFile } from "./plugin-files.js";
import { projectsRegistryFile } from "./projects.js";
import { changeRegistry, writeRegistry } from "./registry.js";

const REGISTRY_VERSION = 1;
const COPY_NAME = /^[a-z0-9-]+\.[a-f0-9]{12}$/;

/** `~/.config/devroll/designplane-plugins.json`, beside the list of projects. The copies are in a folder beside it. */
export function pluginsRegistryFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(projectsRegistryFile(env)), "designplane-plugins.json");
}
const copiesFolder = (file: string) => join(dirname(file), "designplane-plugins");

const registeredPluginSchema = z.object({
  name: z.string().min(1),
  /** The folder of its copy. Every `add` makes a new one, so a page that is being read never changes. */
  copy: z.string().regex(COPY_NAME),
  /** The real paths of the projects it is on for. */
  projects: z.array(z.string().min(1)),
});
type RegisteredPlugin = z.infer<typeof registeredPluginSchema>;

/** Display what can be read. A change requires every entry, and starts empty only when the list is missing. */
async function readEntries(file: string, strict = false): Promise<RegisteredPlugin[]> {
  try {
    const parsed = z.object({ plugins: z.array(z.unknown()) }).parse(JSON.parse((await readFileInside(dirname(file), basename(file), "plugins list", PLUGIN_LIMITS.fileBytes)).toString("utf8")));
    if (strict) return z.array(registeredPluginSchema).parse(parsed.plugins);
    return parsed.plugins.flatMap((entry) => {
      const plugin = registeredPluginSchema.safeParse(entry);
      return plugin.success ? [plugin.data] : [];
    });
  } catch (error) {
    if (strict) {
      const missing = errnoCode(error) === "ENOENT" && await lstat(file).then(() => false, (cause: unknown) => errnoCode(cause) === "ENOENT");
      if (!missing) throw error;
    }
    return [];
  }
}

const refuse = (message: string, options?: ErrorOptions) => new DesignplaneFileError("invalid_request", printable(message), options);

/** A plugin's folder whose files have passed every check, with what they held when they were checked. */
export interface CheckedPlugin {
  readonly folder: string;
  readonly plugin: PluginFile;
  readonly files: ReadonlyMap<string, Buffer>;
}

/**
 * Checks a plugin before it is added: `plugin.json`, and each page it names by its place, kind, size and what it
 * holds. Only those files are read. One wrong entry refuses the whole plugin, with the field named.
 */
export async function checkPluginFolder(path: string): Promise<CheckedPlugin> {
  let folder: string;
  try {
    folder = await realpath(path);
  } catch (error) {
    throw new DesignplaneFileError("not_found", printable(`There is no folder ${JSON.stringify(path)}.`), { cause: error });
  }
  const files = new Map<string, Buffer>();
  let total = 0;
  const read = async (name: string, field: string): Promise<string> => {
    const refused = (why: string, options?: ErrorOptions) => refuse(`${field}: ${why}`, options);
    const data = await readFileInside(folder, name, JSON.stringify(name), PLUGIN_LIMITS.fileBytes).catch((error: Error) => {
      if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") throw refused(`there is no file ${JSON.stringify(name)} in the plugin's folder.`, { cause: error });
      throw refused(error.message.replace(/^The /, "").replace("leaves the project through a symbolic link", "is a link out of the plugin's folder"), { cause: error });
    });
    total += data.length;
    if (total > PLUGIN_LIMITS.totalBytes) throw refused("the files of the plugin are larger than 5 MB together.");
    files.set(name, data);
    return data.toString("utf8");
  };

  const parsed = parsePluginFile(await read(PLUGIN_FILE_NAME, PLUGIN_FILE_NAME));
  if (parsed.status !== "ok") throw refuse(parsed.message);
  const { plugin } = parsed;
  if (plugin.places.length + 1 > PLUGIN_LIMITS.files) throw refuse(`${PLUGIN_FILE_NAME}: places: a plugin has at most ${PLUGIN_LIMITS.files} files, this one names ${plugin.places.length + 1}.`);
  const types = plugin.assets.map(({ id }) => id);
  for (const [index, { page, shows }] of plugin.places.entries()) {
    const field = `${PLUGIN_FILE_NAME}: places[${index}].page`;
    const html = await read(page, field);
    try {
      const gap = readPluginPage(page, html, types).gaps.find((gap) => gap.kind === "picture" && !shows.includes(gap.type));
      if (gap?.kind === "picture") throw new Error(`${page} has a picture gap for ${gap.type}, which the place does not name in "shows".`);
    } catch (error) {
      throw refuse(`${field}: ${(error as Error).message}`, { cause: error });
    }
  }
  return { folder, plugin, files };
}

/** Copies a checked plugin to the user's own folder and switches it on for one project. An older copy is replaced. */
export async function addPlugin(checked: CheckedPlugin, projectRoot: string, file: string = pluginsRegistryFile()): Promise<void> {
  const root = await realpath(projectRoot);
  const { name } = checked.plugin;
  await changeRegistry(file, "Designplane plugins list", async () => {
    const plugins = await readEntries(file, true);
    const known = plugins.find((plugin) => plugin.name === name);
    const copies = copiesFolder(file);
    const copy = `${name}.${randomBytes(6).toString("hex")}`;
    const unfinished = join(copies, `.${copy}`);
    try {
      for (const [path, data] of checked.files) {
        await mkdir(dirname(join(unfinished, path)), { recursive: true, mode: 0o700 });
        await writeFile(join(unfinished, path), data, { mode: 0o600, flag: "wx" });
      }
      await rename(unfinished, join(copies, copy));
      const entry: RegisteredPlugin = { name, copy, projects: [...new Set([...known?.projects ?? [], root])] };
      await writeRegistry(file, { schemaVersion: REGISTRY_VERSION, plugins: [...plugins.filter((plugin) => plugin.name !== name), entry] }, PLUGIN_LIMITS.fileBytes);
    } catch (error) {
      await Promise.all([unfinished, join(copies, copy)].map((folder) => rm(folder, { recursive: true, force: true })));
      throw error;
    }
    if (known) await rm(join(copies, known.copy), { recursive: true, force: true });
  });
}

/** Switches a plugin off for one project. False when it was not on there. */
export async function switchPluginOff(name: string, projectRoot: string, file: string = pluginsRegistryFile()): Promise<boolean> {
  const root = await realpath(projectRoot);
  return changeRegistry(file, "Designplane plugins list", async () => {
    const plugins = await readEntries(file, true);
    const known = plugins.find((plugin) => plugin.name === name);
    if (!known?.projects.includes(root)) return false;
    const next = plugins.map((plugin) => (plugin === known ? { ...plugin, projects: plugin.projects.filter((project) => project !== root) } : plugin));
    await writeRegistry(file, { schemaVersion: REGISTRY_VERSION, plugins: next }, PLUGIN_LIMITS.fileBytes);
    return true;
  });
}

/** Deletes a plugin's copy, for every project. False when there is no such plugin. */
export async function removePlugin(name: string, file: string = pluginsRegistryFile()): Promise<boolean> {
  return changeRegistry(file, "Designplane plugins list", async () => {
    const plugins = await readEntries(file, true);
    const known = plugins.find((plugin) => plugin.name === name);
    if (!known) return false;
    await writeRegistry(file, { schemaVersion: REGISTRY_VERSION, plugins: plugins.filter((plugin) => plugin !== known) }, PLUGIN_LIMITS.fileBytes);
    await rm(join(copiesFolder(file), known.copy), { recursive: true, force: true });
    return true;
  });
}

export interface InstalledPlugin {
  readonly name: string;
  /** Its copy in the user's own folder. */
  readonly folder: string;
  readonly projects: readonly string[];
  /** Its `plugin.json`, read now: a copy can be damaged, or be for another interface than this version has. */
  readonly read: PluginRead;
}

/** Every plugin that has a copy, by name. */
export async function readPlugins(file: string = pluginsRegistryFile()): Promise<InstalledPlugin[]> {
  const entries = (await readEntries(file)).sort((a, b) => a.name.localeCompare(b.name));
  return Promise.all(entries.map(async ({ name, copy, projects }) => {
    const folder = join(copiesFolder(file), copy);
    const read = await readPluginFile(folder).catch((error: Error): PluginRead => ({ status: "invalid", message: printable(error.message) }));
    return { name, folder, projects, read };
  }));
}

/** A page of an installed plugin, as it was copied. `page` comes from its checked `plugin.json`. */
export async function readPluginPageFile(folder: string, page: string): Promise<string> {
  return (await readFileInside(folder, page, page, PLUGIN_LIMITS.fileBytes)).toString("utf8");
}

/** The plugins that are on for a project. Only the user's own list says so, never a file of the project. */
export async function pluginsOfProject(projectRoot: string, file: string = pluginsRegistryFile()): Promise<InstalledPlugin[]> {
  const root = await realpath(projectRoot);
  return (await readPlugins(file)).filter(({ projects }) => projects.includes(root));
}
