/** The made-up plugin and its brands, as the daemon says them. */
import { parseAssetsFile, parsePluginFile, type PlacesInfo, type PluginFile } from "@designplane/core";
import assets from "../../../e2e/test/support/pebble-project/assets.json";
import plugin from "../../../e2e/test/support/pebble/plugin.json";

export function pebble(change: (plugin: PluginFile) => void = () => undefined): PlacesInfo {
  const read = parsePluginFile(JSON.stringify(plugin));
  const project = parseAssetsFile(JSON.stringify(assets));
  if (read.status !== "ok" || project.status !== "ok") throw new Error("The made-up plugin or its brands cannot be read.");
  change(read.plugin);
  return {
    plugins: [{ plugin: read.plugin, revision: "copy-1" }],
    brands: project.assets.brands.map((brand) => ({ brand, revision: `${brand.id}-1` })),
    problems: [],
  };
}
