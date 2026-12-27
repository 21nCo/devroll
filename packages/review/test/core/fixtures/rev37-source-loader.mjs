const source = new URL("../../../src/", import.meta.url);

// Follow the package's emitted module names when running these contracts directly against source.
export function resolve(specifier, context, nextResolve) {
  if (context.parentURL && specifier.startsWith(".") && specifier.endsWith(".js")) {
    const target = new URL(specifier, context.parentURL);
    if (target.href.startsWith(source.href)) {
      return nextResolve(target.href.slice(0, -3) + ".ts", context);
    }
  }
  return nextResolve(specifier, context);
}
