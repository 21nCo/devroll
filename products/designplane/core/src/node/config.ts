import { readFile, stat } from "node:fs/promises";
import * as nodeModule from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { projectConfigSchema, type ProjectConfig } from "../contract.js";
import { DesignplaneFileError, errnoCode } from "./errors.js";
import { normaliseFramesDirectory } from "./paths.js";

export const CONFIG_FILE_NAMES = ["designplane.config.ts", "designplane.config.js", "designplane.config.mjs", "designplane.config.json"] as const;

/** `config.framesDirectory`, or the default: validated, project-relative, forward slashes, no trailing slash. */
export function resolveFramesDirectory(config: ProjectConfig): string {
  return normaliseFramesDirectory(config.framesDirectory);
}

async function importTypeScript(path: string): Promise<unknown> {
  try {
    return await import(`${pathToFileURL(path).href}?t=${Date.now()}`);
  } catch (error) {
    if (errnoCode(error) !== "ERR_UNKNOWN_FILE_EXTENSION") throw error;
  }
  // A Node.js that does not load .ts files itself: remove the types and load the result. The config is plain data,
  // so it has nothing to import relative to its own location.
  const strip = (nodeModule as unknown as { stripTypeScriptTypes?: (code: string) => string }).stripTypeScriptTypes;
  if (!strip) {
    throw new DesignplaneFileError("invalid_request", "This Node.js cannot load designplane.config.ts. Rename it to designplane.config.js or designplane.config.json.");
  }
  const code = strip(await readFile(path, "utf8"));
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

async function loadFile(path: string): Promise<unknown> {
  if (path.endsWith(".json")) return JSON.parse(await readFile(path, "utf8"));
  const loaded = (path.endsWith(".ts") ? await importTypeScript(path) : await import(`${pathToFileURL(path).href}?t=${Date.now()}`)) as { default?: unknown; config?: unknown };
  return loaded.default ?? loaded.config ?? {};
}

/**
 * Loads `designplane.config.{ts,js,mjs,json}` from the project root; a project without one gets the defaults. The
 * config's default export (or the JSON document) must match `projectConfigSchema`.
 */
export async function loadProjectConfig(projectRoot: string): Promise<ProjectConfig> {
  for (const name of CONFIG_FILE_NAMES) {
    const path = join(projectRoot, name);
    try {
      if (!(await stat(path)).isFile()) continue;
    } catch (error) {
      if (errnoCode(error) === "ENOENT") continue;
      throw error;
    }
    let raw: unknown;
    try {
      raw = await loadFile(path);
    } catch (error) {
      if (error instanceof DesignplaneFileError) throw error;
      throw new DesignplaneFileError("invalid_request", `${name} could not be loaded: ${(error as Error).message}`, { cause: error });
    }
    const parsed = projectConfigSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new DesignplaneFileError("invalid_request", `${name} is not a valid Designplane config${issue ? ` (${issue.path.join(".") || "root"}: ${issue.message})` : ""}.`);
    }
    // Checked here so that a bad directory is reported with the config file's name.
    resolveFramesDirectory(parsed.data);
    return parsed.data;
  }
  return {};
}
