import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import type { Plugin, Rollup } from "vite";

/** The package a page registers its dev controls with. */
export const CONTROLS_ID = "@iterbar/controls";
/** Its production module: the same exports with no registry, so nothing registers and no handler is kept. */
export const CONTROLS_PRODUCTION_ID = "@iterbar/controls/production";
/** Its development entry by an explicit subpath, whatever the resolve conditions (a `NODE_ENV=production vite dev`). */
export const CONTROLS_DEVELOPMENT_ID = "@iterbar/controls/development";

type ResolveContext = Pick<Rollup.PluginContext, "resolve">;
type ResolveOptions = Parameters<Rollup.PluginContext["resolve"]>[2];

/** Resolves `target` instead of `@iterbar/controls`, or null when the installation has no such subpath (an older one). */
async function redirect(context: ResolveContext, target: string, importer: string | undefined, options: ResolveOptions): Promise<Rollup.ResolvedId | null> {
  try {
    return await context.resolve(target, importer, { ...options, skipSelf: true });
  } catch {
    // Vite's resolver throws for a subpath the package's `exports` do not list.
    return null;
  }
}

/** The production module's file, as Node finds it from the importer (or the working directory), or null. */
function productionFile(importer: string | undefined): string | null {
  try {
    const from = importer !== undefined && isAbsolute(importer) ? importer : join(process.cwd(), "index.js");
    return createRequire(from).resolve(CONTROLS_PRODUCTION_ID);
  } catch {
    return null;
  }
}

/**
 * In a build, resolves an import of `@iterbar/controls` to the package's production module, from the importer's own
 * installation, so no dev control reaches the bundle whatever the build's resolve conditions are. The module is always
 * bundled: a server build that left it external (`ssr.external`, or a package in `node_modules`) would keep each
 * `registerDevControl` call and its handler, since the bundler cannot see that the external function ignores them.
 * Returns null for any other import, and for an installation without that module (an older `@iterbar/controls`): its
 * import then resolves as usual, and `iterbar check` fails the build if the registry is in its output.
 */
export async function resolveControlsForBuild(
  context: ResolveContext,
  source: string,
  importer: string | undefined,
  options: ResolveOptions,
): Promise<Rollup.ResolvedId | null> {
  if (source !== CONTROLS_ID) return null;
  const resolved = await redirect(context, CONTROLS_PRODUCTION_ID, importer, options);
  if (resolved === null || !resolved.external) return resolved;
  const file = productionFile(importer);
  return file === null ? resolved : { ...resolved, id: file, external: false };
}

/** In `vite dev`, resolves `@iterbar/controls` to its development entry, so the page keeps its controls. */
export async function resolveControlsForDev(
  context: ResolveContext,
  source: string,
  importer: string | undefined,
  options: ResolveOptions,
): Promise<Rollup.ResolvedId | null> {
  return source === CONTROLS_ID ? redirect(context, CONTROLS_DEVELOPMENT_ID, importer, options) : null;
}

/** The build resolution in a worker build, which runs the worker plugins only. */
export function controlsWorkerPlugin(): Plugin {
  return {
    name: "iterbar:controls-strip",
    enforce: "pre",
    apply: "build",
    resolveId(source, importer, options) {
      return resolveControlsForBuild(this, source, importer, options);
    },
  };
}
