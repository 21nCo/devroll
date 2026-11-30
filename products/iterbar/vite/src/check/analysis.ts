import type { PluginObj, PluginPass, types as BabelTypes } from "@babel/core";
import { sourcePath, type SourceRoot } from "../source/location.js";
import { REACT_PACKAGE, reactVariantsPlugin } from "./react.js";
import { SVELTE_PACKAGE, svelteUsages, svelteVariants, type SvelteParser } from "./svelte.js";
import { activeCollector, describeUsage, isLeftover, usageKey, type VariantsUsage } from "./usage.js";

type BabelPlugin = (babel: { readonly types: typeof BabelTypes }) => PluginObj<PluginPass>;

/** A Babel options object as `@vitejs/plugin-react` passes it to `api.reactBabel`. */
interface BabelOptions {
  plugins: unknown[];
}

/** 1-based line and column of an offset. */
function position(code: string, offset: number): { line: number; column: number } {
  const before = code.slice(0, Math.max(0, offset));
  return { line: before.split("\n").length, column: offset - (before.lastIndexOf("\n") + 1) + 1 };
}

/** How many usages a warning lists before it counts the rest. */
const MAX_LISTED = 10;

/**
 * The plugin's analysis mode, in `vite build`: it records every `Variants` usage of the project's source that the
 * framework compilers read (Svelte components through the app's `svelte/compiler`, React modules through
 * `@vitejs/plugin-react`'s Babel pass). A usage whose variants cannot be read statically counts as more than one
 * variant. Under `iterbar check` the usages go to the check; a plain build warns about slots that still have more than
 * one variant. Nothing in the bundle changes.
 */
export class VariantsAnalysis {
  readonly #usages = new Map<string, VariantsUsage>();
  readonly #warned = new Set<string>();
  /** React-capable modules that name `@iterbar/react`, by module id, until the Babel pass reads them. */
  readonly #pending = new Map<string, string>();
  readonly #plugins = new WeakMap<SourceRoot, BabelPlugin>();

  /** A build that uses the plugin started: `iterbar check` counts it, to know the analysis ran. */
  start(): void {
    const collector = activeCollector();
    if (collector) collector.builds += 1;
  }

  #record(usage: VariantsUsage): void {
    const key = usageKey(usage);
    this.#usages.set(key, usage);
    activeCollector()?.usages.set(key, usage);
  }

  /**
   * Reads one module ahead of the framework plugins. A Svelte component is analysed here; a script module that names
   * `@iterbar/react` waits for the Babel pass; a script module that names `@iterbar/svelte`'s `Variants` uses it outside
   * a component's markup, which cannot be checked.
   */
  transform(code: string, id: string, root: SourceRoot, svelte: () => SvelteParser | null): void {
    const file = sourcePath(root, id);
    if (file === null) return;
    if (id.endsWith(".svelte")) {
      const parser = svelte();
      const found = parser ? svelteVariants(parser, code, id) : null;
      if (found) for (const usage of svelteUsages(found, code, file)) this.#record(usage);
      else if (code.includes(SVELTE_PACKAGE)) {
        this.#record({ file, line: 1, column: 1, framework: "svelte", slot: null, variants: null, reason: "the component could not be parsed" });
      }
      return;
    }
    if (code.includes(REACT_PACKAGE)) this.#pending.set(id, file);
    const at = code.indexOf(SVELTE_PACKAGE);
    if (at !== -1 && /\bVariants\b/.test(code)) {
      this.#record({
        file, ...position(code, at), framework: "svelte", slot: null, variants: null,
        reason: "Variants is used outside a component's markup, so its variants cannot be checked",
      });
    }
  }

  /** `api.reactBabel`: adds the analysis to `@vitejs/plugin-react`'s Babel pass of a module that names `@iterbar/react`. */
  reactBabel(babel: BabelOptions, id: string, root: SourceRoot): void {
    if (!this.#pending.has(id)) return;
    let plugin = this.#plugins.get(root);
    if (!plugin) {
      plugin = reactVariantsPlugin(root, (usage) => this.#record(usage), (analyzed) => this.#pending.delete(analyzed));
      this.#plugins.set(root, plugin);
    }
    babel.plugins.push(plugin);
  }

  /**
   * The end of one build: a module that names `@iterbar/react` and that the Babel pass never read (no
   * `@vitejs/plugin-react`, or a file type it does not compile) fails closed. A plain build then warns about each slot
   * it has not warned about yet.
   */
  finish(warn: (message: string) => void): void {
    for (const [, file] of this.#pending) {
      this.#record({
        file, line: 1, column: 1, framework: "react", slot: null, variants: null,
        reason: `the module imports ${REACT_PACKAGE} but @vitejs/plugin-react's Babel pass did not compile it, so its Variants cannot be checked`,
      });
    }
    this.#pending.clear();
    if (activeCollector()) return;
    const fresh = [...this.#usages.values()].filter((usage) => isLeftover(usage) && !this.#warned.has(usageKey(usage)));
    if (fresh.length === 0) return;
    for (const usage of fresh) this.#warned.add(usageKey(usage));
    const listed = fresh.slice(0, MAX_LISTED).map((usage) => `  ${describeUsage(usage)}`);
    if (fresh.length > MAX_LISTED) listed.push(`  and ${fresh.length - MAX_LISTED} more`);
    warn(`${fresh.length === 1 ? "A Variants slot still has" : `${fresh.length} Variants slots still have`} more than one variant `
      + `(the build renders each slot's default). Choose a winner in the Iterbar bar; \`iterbar check\` fails while any is left:\n${listed.join("\n")}`);
  }
}
