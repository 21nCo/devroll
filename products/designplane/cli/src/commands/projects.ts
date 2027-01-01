import { basename, join } from "node:path";
import { readFile } from "node:fs/promises";
import { listKnownProjects, openFileUrl, registerProject, type ListKnownProjectsOptions } from "@designplane/core/node";
import type { CommandResult } from "./shared.js";

/** `designplane projects`: every project known on this machine, with whether it runs and where its canvas is. */
export async function runProjects(options: ListKnownProjectsOptions = {}): Promise<CommandResult> {
  const projects = await listKnownProjects(options);
  if (projects.length === 0) {
    return { exitCode: 0, data: { projects }, lines: ["No Designplane projects yet. Create one with `designplane new <name>`, or run `designplane init` in a Vite project."] };
  }
  const width = Math.max(...projects.map((project) => project.name.length));
  const pathWidth = Math.max(...projects.map((project) => project.displayPath.length));
  return {
    exitCode: 0,
    data: { projects },
    lines: projects.map((project) => {
      const status = project.canvasUrl === null ? "stopped" : `running  ${openFileUrl(project.root)}`;
      return `${project.name.padEnd(width)}  ${project.displayPath.padEnd(pathWidth)}  ${status}`;
    }),
  };
}

/** The name a project goes by: its package name, or its folder's name. */
export async function projectName(root: string): Promise<string> {
  try {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { name?: unknown };
    if (typeof manifest.name === "string" && manifest.name) return manifest.name;
  } catch {
    // No readable manifest: the folder names the project.
  }
  return basename(root);
}

/**
 * Adds a project that a command created or set up to the user's list, so it shows in every canvas's projects home
 * before its first start. A list that cannot be written never fails the command.
 */
export async function rememberProject(root: string, options: { name?: string; framesDirectory?: string; file?: string } = {}): Promise<void> {
  const { file, name, framesDirectory } = options;
  await registerProject({ root, name: name ?? await projectName(root), ...(framesDirectory === undefined ? {} : { framesDirectory }) }, file).catch(() => undefined);
}
