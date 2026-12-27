import { resolve as resolveCore } from "../../core/fixtures/rev37-source-loader.mjs";

// Load the adapter's actual core primitives without loading the package barrel and its npm dependencies.
export function resolve(specifier, context, nextResolve) {
  if (context.parentURL && specifier === "../core/index.js"
    && new URL(specifier, context.parentURL).href === new URL("../../../src/core/index.js", import.meta.url).href) {
    return nextResolve(new URL("./rev37-isolated-core.mjs", import.meta.url).href, context);
  }
  return resolveCore(specifier, context, nextResolve);
}
