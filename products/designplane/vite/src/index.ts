import type { Plugin } from "vite";
import { createDesignplanePlugin, type DesignplanePluginOptions } from "./plugin.js";

export type { PluginConfigResponse } from "./endpoint.js";
export type { DesignplanePluginOptions } from "./plugin.js";

/**
 * The Designplane Vite plugin, for `vite dev` only. It serves each frame file of the project as a page
 * (`/__designplane/frame/<screen>/<name>`), lists the frames (`/__designplane/frames.json`), starts the tile runtime on
 * the pages the Designplane canvas frames, connects the dev server to the project's Designplane daemon and prints the
 * canvas URL. It never serves `.designplane/`. A build gets nothing from it.
 */
export function designplane(options: DesignplanePluginOptions = {}): Plugin {
  return createDesignplanePlugin(options);
}

export default designplane;
