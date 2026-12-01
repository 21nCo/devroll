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

/** The `@vitejs/plugin-react` plugin whose transform runs the Babel pass and calls each `api.reactBabel` hook. */
const REACT_BABEL_PLUGIN = "vite:react-babel";

type Transform = (this: unknown, code: string, id: string, ...rest: unknown[]) => unknown;

/** The code `@vitejs/plugin-react` compiles, read where its `api.reactBabel` hooks run; see {@link reactCompiles}. */
export interface ReactCompiles {
  /** Makes the code that the React plugin among `plugins` receives readable from its hooks. */
  readonly watch: (plugins: readonly { readonly name: string; transform?: unknown }[]) => void;
  /** The code the React plugin's transform received for module `id`, while that transform calls its hooks; otherwise null. */
  readonly codeOf: (id: string) => string | null;
  /** Records, from a hook, that the analysis joined the Babel pass of module `id` that the React plugin is running. */
  readonly join: (id: string) => void;
}

/**
 * The code `@vitejs/plugin-react` compiles, which its `api.reactBabel` hooks do not receive: its transform, after every
 * transform before it, is wrapped to hold the code while it runs up to its first `await`, which is where it calls the
 * hooks. The analysis parses that code, so it never asks for a Babel pass on code the pass cannot parse.
 *
 * Hooks after Iterbar's can still change the options (a parser plugin added or removed), so the pass decides: when one
 * that the analysis joined fails, `failed` is told (and leaves the analysis out of the module), and the transform runs
 * again. Its hooks then run without the analysis, so the plugin skips Babel, or fails, as it would without Iterbar.
 */
export function reactCompiles(failed: (id: string) => void): ReactCompiles {
  const wrappers = new WeakSet<Transform>();
  let current: { readonly id: string; readonly code: string; joined: boolean } | null = null;
  return {
    watch(plugins) {
      for (const plugin of plugins) {
        if (plugin.name !== REACT_BABEL_PLUGIN) continue;
        const hook = plugin.transform as Transform | { handler?: Transform } | undefined;
        const original = typeof hook === "function" ? hook : hook?.handler;
        if (typeof original !== "function" || wrappers.has(original)) continue;
        const wrapper: Transform = function (code, id, ...rest) {
          const run = (): { readonly joined: boolean; readonly result: unknown } => {
            const outer = current;
            const call = { id, code, joined: false };
            current = call;
            try {
              const result = original.call(this, code, id, ...rest);
              return { joined: call.joined, result };
            } finally {
              current = outer;
            }
          };
          const first = run();
          if (!first.joined) return first.result;
          return Promise.resolve(first.result).catch(() => {
            failed(id);
            return run().result;
          });
        };
        wrappers.add(wrapper);
        if (typeof hook === "function") plugin.transform = wrapper;
        else hook!.handler = wrapper;
      }
    },
    codeOf: (id) => (current !== null && current.id === id ? current.code : null),
    join(id) {
      if (current !== null && current.id === id) current.joined = true;
    },
  };
}
