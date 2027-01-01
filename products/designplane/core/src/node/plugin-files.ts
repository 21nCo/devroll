import { ASSETS_FILE_NAME, assetFilePaths, parseAssetsFile, parsePluginFile, PLUGIN_FILE_NAME, type AssetsRead, type PluginRead } from "../plugins/schema.js";
import { errnoCode, isDesignplaneFileError } from "./errors.js";
import { normaliseFramesDirectory, readFileInside, resolveInside } from "./paths.js";

/** What a plugin may hold: `plugin.json` and its pages together. */
export const PLUGIN_LIMITS = Object.freeze({ files: 64, fileBytes: 1024 * 1024, totalBytes: 5 * 1024 * 1024 });
const MAX_ASSETS_BYTES = 1024 * 1024;

async function readText(root: string, path: string, maxBytes: number): Promise<string | null> {
  try {
    return (await readFileInside(root, path, path, maxBytes)).toString("utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") return null;
    throw error;
  }
}

/** Reads the `plugin.json` of a plugin's folder, saying whether it is missing or what is wrong with it. */
export async function readPluginFile(folder: string): Promise<PluginRead> {
  const source = await readText(folder, PLUGIN_FILE_NAME, PLUGIN_LIMITS.fileBytes);
  return source === null ? { status: "missing" } : parsePluginFile(source);
}

/** Reads the project's `assets.json`. A picture that is a link out of the project makes the file invalid. */
export async function readAssetsFile(projectRoot: string, framesDirectory?: string): Promise<AssetsRead> {
  const path = `${normaliseFramesDirectory(framesDirectory)}/${ASSETS_FILE_NAME}`;
  try {
    const source = await readText(projectRoot, path, MAX_ASSETS_BYTES);
    if (source === null) return { status: "missing" };
    const read = parseAssetsFile(source);
    if (read.status !== "ok") return read;
    for (const [index, brand] of read.assets.brands.entries()) {
      for (const file of assetFilePaths(brand)) await resolveInside(projectRoot, file.path, `path in ${ASSETS_FILE_NAME}, brands[${index}].${file.field},`);
    }
    return read;
  } catch (error) {
    if (isDesignplaneFileError(error)) return { status: "invalid", message: error.message };
    throw error;
  }
}
