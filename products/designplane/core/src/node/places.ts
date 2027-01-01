import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { PlacesInfo } from "../contract.js";
import { printable } from "../plugins/messages.js";
import { ASSETS_FILE_NAME, assetFilePaths, type Brand } from "../plugins/schema.js";
import { normaliseFramesDirectory } from "./paths.js";
import { projectPictureDigest } from "./pictures.js";
import { readAssetsFile } from "./plugin-files.js";
import { pluginsOfProject, pluginsRegistryFile } from "./plugins.js";

export interface PlacesRead {
  readonly places: PlacesInfo;
  /** The folders whose files decide what the places show, besides the frames directory. */
  readonly folders: readonly string[];
}

const revision = (parts: readonly string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);

/**
 * The plugins that are on for a project, its brands, and what is wrong with either. A plugin that cannot be read is
 * left out with a message. Without a plugin nothing of the project is read.
 */
export async function readPlaces(projectRoot: string, framesDirectory?: string, pluginsFile: string = pluginsRegistryFile()): Promise<PlacesRead> {
  const folders = new Set([dirname(pluginsFile)]);
  const plugins: PlacesInfo["plugins"] = [];
  const problems: PlacesInfo["problems"] = [];
  const installed = await pluginsOfProject(projectRoot, pluginsFile);
  for (const { name, folder, read } of installed) {
    // Every `add` makes a copy with a new name.
    if (read.status === "ok") plugins.push({ plugin: read.plugin, revision: revision([folder]) });
    else problems.push({ plugin: name, message: read.status === "missing" ? "Its copy is not there any more. Add it again." : read.message });
  }
  const none = { places: { plugins, brands: [], problems }, folders: [...folders] };
  if (installed.length === 0) return none;

  const assets = await readAssetsFile(projectRoot, framesDirectory);
  if (assets.status !== "ok") {
    problems.push({ plugin: null, message: assets.status === "invalid" ? assets.message : `There is no ${ASSETS_FILE_NAME} in ${normaliseFramesDirectory(framesDirectory)}. It says which brands and pictures the project has.` });
    return none;
  }
  const readBrand = async (brand: Brand) => {
    const parts = [JSON.stringify(brand)];
    for (const { field, path } of assetFilePaths(brand)) {
      folders.add(dirname(join(projectRoot, path)));
      try {
        parts.push(await projectPictureDigest(projectRoot, path));
      } catch (error) {
        parts.push("");
        problems.push({ plugin: null, message: printable(`${ASSETS_FILE_NAME}: ${brand.id}: ${field}: ${(error as Error).message}`) });
      }
    }
    return { brand, revision: revision(parts) };
  };
  const brands: PlacesInfo["brands"] = [];
  for (const brand of assets.assets.brands) brands.push(await readBrand(brand));
  return { places: { plugins, brands, problems }, folders: [...folders] };
}
