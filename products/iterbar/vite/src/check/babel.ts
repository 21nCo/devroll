import { createRequire } from "node:module";
import { join } from "node:path";
import type { ReactBabelOptions } from "../source/index.js";

/** Whether `@vitejs/plugin-react`'s Babel pass can parse module `id`, whose code is `code`, with the options `babel` its hooks receive. */
export type ReactParse = (code: string, id: string, babel: ReactBabelOptions) => boolean;

type ParseSync = (code: string, options: Record<string, unknown>) => unknown;

/** `@babel/core`'s `parseSync` as `@vitejs/plugin-react` loads it, by app root; null where it cannot be loaded. */
const parsers = new Map<string, ParseSync | null>();

function loadParseSync(appRoot: string): ParseSync | null {
  try {
    const plugin = createRequire(join(appRoot, "package.json")).resolve("@vitejs/plugin-react");
    const { parseSync } = createRequire(plugin)("@babel/core") as { parseSync?: unknown };
    return typeof parseSync === "function" ? parseSync as ParseSync : null;
  } catch {
    return null;
  }
}

/**
 * The parse that `@vitejs/plugin-react` (as the app at `appRoot` resolves it) runs before its Babel plugins, or null
 * when its `@babel/core` cannot be loaded. It parses as the plugin does: with the hook's options (plugins, presets and
 * `parserOpts`, which may enable syntax such as decorators), as a module, with JSX unless the file is `.ts` and with
 * TypeScript for `.ts` and `.tsx`. A module it cannot parse would make that Babel pass throw.
 */
export function reactParse(appRoot: string): ReactParse | null {
  if (!parsers.has(appRoot)) parsers.set(appRoot, loadParseSync(appRoot));
  const parseSync = parsers.get(appRoot) ?? null;
  if (parseSync === null) return null;
  return (code, id, babel) => {
    const options = babel as ReactBabelOptions & { parserOpts?: { plugins?: unknown[] } };
    const path = id.split("?")[0]!;
    const parserPlugins = [...(options.parserOpts?.plugins ?? [])];
    if (!path.endsWith(".ts")) parserPlugins.push("jsx");
    if (/\.tsx?$/.test(path)) parserPlugins.push("typescript");
    try {
      parseSync(code, {
        ...options, root: appRoot, filename: id, sourceFileName: path, plugins: [...options.plugins],
        parserOpts: { ...options.parserOpts, sourceType: "module", allowAwaitOutsideFunction: true, plugins: parserPlugins },
      });
      return true;
    } catch {
      return false;
    }
  };
}
