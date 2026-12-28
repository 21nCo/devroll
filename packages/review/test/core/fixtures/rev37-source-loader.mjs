const reviewSource = new URL("../../../src/", import.meta.url);

// Follow the package's emitted module names when running these contracts directly against source.
export function resolve(specifier, context, nextResolve) {
  if (!context.parentURL?.startsWith("file:") || !/^\.\.?\//.test(specifier)) {
    return nextResolve(specifier, context);
  }
  const target = new URL(specifier, context.parentURL);
  if (target.href.startsWith(reviewSource.href) && target.pathname.endsWith(".js")) {
    target.pathname = target.pathname.slice(0, -3) + ".ts";
    return nextResolve(target.href, context);
  }
  return nextResolve(specifier, context);
}
