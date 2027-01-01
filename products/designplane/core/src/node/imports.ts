/** One module specifier found in a source file. `start` and `end` bound the specifier text, without its quotes. */
export interface ImportSpecifier {
  readonly specifier: string;
  readonly start: number;
  readonly end: number;
}

const IMPORT_PATTERNS: readonly RegExp[] = [
  // import x from "y", import { a } from "y", export * from "y" (also across lines)
  /\b(?:import|export)\s+(?:type\s+)?[^"'`;]*?\bfrom\s*(["'])([^"'\n]+)\1/g,
  // import "y"
  /\bimport\s*(["'])([^"'\n]+)\1/g,
  // import("y") and require("y")
  /\b(?:import|require)\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g,
];

/**
 * Finds module specifiers with a light textual scan. It does not parse the language, so a specifier inside a comment
 * or a string is also reported; callers use it for warnings and for rewriting relative paths, where that is harmless.
 */
export function scanImports(source: string): ImportSpecifier[] {
  const found = new Map<number, ImportSpecifier>();
  for (const pattern of IMPORT_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[2] as string;
      const start = (match.index ?? 0) + match[0].lastIndexOf(specifier);
      found.set(start, { specifier, start, end: start + specifier.length });
    }
  }
  return [...found.values()].sort((a, b) => a.start - b.start);
}

/** Why a specifier cannot work in a frame, or null when nothing is known against it. */
export function frameImportWarning(specifier: string): string | null {
  if (specifier === "$app" || specifier.startsWith("$app/")) {
    return `\`${specifier}\` is not available in a frame: frames run outside the SvelteKit runtime. Pass the value as a prop, or show the screen as a route tile.`;
  }
  if (specifier.startsWith("$env/") && specifier.includes("private")) {
    return `\`${specifier}\` is private server configuration and cannot be imported by a frame.`;
  }
  if (specifier === "server-only" || specifier.startsWith("$lib/server") || /(^|[/.])server(\.[cm]?[jt]s)?$/.test(specifier) || /\.server(\.[cm]?[jt]s)?$/.test(specifier)) {
    return `\`${specifier}\` is server-only code and cannot run in a frame, which renders in the browser.`;
  }
  if (specifier.startsWith("node:")) {
    return `\`${specifier}\` is a Node.js module and cannot run in a frame, which renders in the browser.`;
  }
  return null;
}
