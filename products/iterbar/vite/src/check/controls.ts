import type { OutputFile } from "./usage.js";

/**
 * The fixed string `@iterbar/controls` puts in built code wherever its registry is reachable (the registry's
 * `Symbol.toStringTag` and the page's shared registry key); its production module never contains it. It must stay
 * equal to the package's `DEV_CONTROLS_REGISTRY_MARKER`.
 */
export const DEV_CONTROLS_REGISTRY_MARKER = "iterbar.controls.registry.v1";

/** One output file that still carries the dev controls registry, or whose content the check cannot read. */
export interface ControlsLeftover {
  /** The file's name in its build's output. */
  readonly file: string;
  /** The build whose output it is, as the check's report names it. */
  readonly build: string;
  /** Why it fails the check. */
  readonly reason: "registry" | "external" | "unreadable";
}

/**
 * The package by name, any subpath, or a file of an installation of it by path. Its production module counts too: left
 * external, the bundle keeps every registration call with its handler.
 */
const CONTROLS_IMPORT = /^@iterbar\/controls(?:$|\/)|[\\/]node_modules[\\/]@iterbar[\\/]controls[\\/]/;

/** Whether a chunk leaves `@iterbar/controls` to the runtime: an import that is no chunk of its own output. */
function importsControls(file: OutputFile, chunks: ReadonlySet<string>): boolean {
  return [...(file.imports ?? []), ...(file.dynamicImports ?? [])].some((imported) => !chunks.has(imported) && CONTROLS_IMPORT.test(imported));
}

/** One build output the check covers, as `coverBuild` labels it. */
export interface LabelledOutput {
  readonly label: string;
  readonly output: readonly OutputFile[];
}

const decoder = new TextDecoder("utf-8", { fatal: false });

/** A file's text: a chunk's code, or an asset's source (decoded as UTF-8, which keeps the ASCII marker findable); null when it has none. */
function textOf(file: OutputFile): string | null {
  if (file.type === "chunk") return typeof file.code === "string" ? file.code : null;
  const { source } = file;
  if (typeof source === "string") return source;
  if (source instanceof Uint8Array) return decoder.decode(source);
  return null;
}

/**
 * The files of these outputs that still contain the dev controls registry. Stripping fails closed: any occurrence of
 * the registry's marker counts, wherever it is (code, a copied asset, a source map), and so do a chunk that leaves
 * `@iterbar/controls` to the runtime (an external import, whose registry the output would load) and a chunk or asset
 * whose content the check cannot read. A file listed by several outputs is reported once per build.
 */
export function findDevControls(outputs: readonly LabelledOutput[]): ControlsLeftover[] {
  const found: ControlsLeftover[] = [];
  const seen = new Set<string>();
  for (const { label, output } of outputs) {
    const chunks = new Set(output.filter((file) => file.type === "chunk").map((file) => file.fileName));
    for (const file of output) {
      const key = `${label}\0${file.fileName}`;
      if (seen.has(key)) continue;
      const text = textOf(file);
      const reason = text === null ? "unreadable"
        : text.includes(DEV_CONTROLS_REGISTRY_MARKER) ? "registry"
          : file.type === "chunk" && importsControls(file, chunks) ? "external" : null;
      if (reason === null) continue;
      seen.add(key);
      found.push({ file: file.fileName, build: label, reason });
    }
  }
  return found;
}

/** `assets/index-1a2b.js (the client build): it contains the Iterbar dev controls registry`. */
export function describeControlsLeftover(leftover: ControlsLeftover): string {
  const why = leftover.reason === "registry" ? "it contains the Iterbar dev controls registry"
    : leftover.reason === "external" ? "it imports @iterbar/controls at runtime, so its registrations and handlers stay in the bundle"
      : "iterbar check cannot read its content to rule out the dev controls registry";
  return `${leftover.file} (${leftover.build}): ${why}`;
}
