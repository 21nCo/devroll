import type { Rollup } from "vite";

/** The package a page registers its dev controls with. */
export const CONTROLS_ID = "@iterbar/controls";
/** Its production module: the same exports with no registry, so nothing registers and no handler is kept. */
export const CONTROLS_PRODUCTION_ID = "@iterbar/controls/production";

type ResolveContext = Pick<Rollup.PluginContext, "resolve">;
type ResolveOptions = Parameters<Rollup.PluginContext["resolve"]>[2];

/**
 * In a build, resolves an import of `@iterbar/controls` to the package's production module, from the importer's own
 * installation, so no dev control reaches the bundle whatever the build's resolve conditions are. Returns null for any
 * other import, and for an installation without that module (an older `@iterbar/controls`): its import then resolves
 * as usual, and `iterbar check` fails the build if the registry is in its output.
 */
export async function resolveControlsForBuild(
  context: ResolveContext,
  source: string,
  importer: string | undefined,
  options: ResolveOptions,
): Promise<Rollup.ResolvedId | null> {
  if (source !== CONTROLS_ID) return null;
  return await context.resolve(CONTROLS_PRODUCTION_ID, importer, { ...options, skipSelf: true });
}
