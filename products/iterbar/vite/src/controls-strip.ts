import type { Plugin, Rollup, UserConfig } from "vite";

/** The package a page registers its dev controls with. */
export const CONTROLS_ID = "@iterbar/controls";
/** Its production module: the same exports with no registry, so nothing registers and no handler is kept. */
export const CONTROLS_PRODUCTION_ID = "@iterbar/controls/production";

type ResolveContext = Pick<Rollup.PluginContext, "resolve">;
type ResolveOptions = Parameters<Rollup.PluginContext["resolve"]>[2];

/**
 * In a build, resolves an import of `@iterbar/controls` to the package's production module, from the importer's own
 * installation, so no dev control reaches the bundle whatever the build's resolve conditions are. Returns null for any
 * other import, and for an installation without that module (an older `@iterbar/controls`, whose `exports` make Vite's
 * resolver throw for the subpath): its import then resolves as usual, and `iterbar check` fails the build if the
 * registry is in its output.
 */
export async function resolveControlsForBuild(
  context: ResolveContext,
  source: string,
  importer: string | undefined,
  options: ResolveOptions,
): Promise<Rollup.ResolvedId | null> {
  if (source !== CONTROLS_ID) return null;
  try {
    return await context.resolve(CONTROLS_PRODUCTION_ID, importer, { ...options, skipSelf: true });
  } catch {
    return null;
  }
}

/**
 * The build config that keeps the production module bundled: a server build that left the package external would keep
 * each `registerDevControl` call, and its handler, since the bundler cannot see that the external function ignores it.
 */
export const CONTROLS_BUILD_CONFIG: UserConfig = { ssr: { noExternal: [CONTROLS_ID] } };

/** The same resolution in a worker build, which runs the worker plugins only. */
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
