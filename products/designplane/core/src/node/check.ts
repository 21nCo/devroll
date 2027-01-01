import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { CheckResult } from "../contract.js";
import { errnoCode } from "./errors.js";
import { scanFrames } from "./frames.js";
import { scanImports } from "./imports.js";
import { printable } from "../plugins/messages.js";
import { assetFilePaths, ASSETS_FILE_NAME, type Brand } from "../plugins/schema.js";
import { readLayoutFile } from "./layout.js";
import { measureProjectPicture } from "./pictures.js";
import { readAssetsFile } from "./plugin-files.js";
import { pluginsOfProject, pluginsRegistryFile } from "./plugins.js";
import { isInside, normaliseFramesDirectory, toPosix } from "./paths.js";

type Problem = CheckResult["problems"][number];

const SOURCE_EXTENSIONS = /\.(svelte|tsx|jsx|ts|js|mjs|mts)$/;
const MAX_SCANNED_BYTES = 1_000_000;
const OPENERS: Record<string, string> = { "{": "}", "(": ")", "[": "]" };

/** A `<Variants>` slot found in a source file. `variants` is null when they are not written as an object literal. */
export interface FoundSlot {
  readonly slot: string | null;
  readonly variants: string[] | null;
  readonly line: number;
}

/** The index just past the bracket that closes the one at `open`, skipping strings; -1 when it never closes. */
export function closingIndex(source: string, open: number): number {
  const stack: string[] = [];
  for (let index = open; index < source.length; index += 1) {
    const char = source[index] as string;
    if (char === '"' || char === "'" || char === "`") {
      index = skipString(source, index);
      if (index === -1) return -1;
      continue;
    }
    const closer = OPENERS[char];
    if (closer) stack.push(closer);
    else if (char === stack.at(-1)) {
      stack.pop();
      if (stack.length === 0) return index + 1;
    }
  }
  return -1;
}

/** The index of the quote that closes the string opened at `start`; -1 when it never closes. */
function skipString(source: string, start: number): number {
  const quote = source[start];
  for (let index = start + 1; index < source.length; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === quote) return index;
  }
  return -1;
}

/**
 * The top-level keys of an object literal's body (the text between its braces), or null when they cannot be read for
 * certain: an apostrophe in markup text looks like the start of a string and would hide what follows it.
 */
function topLevelKeys(body: string): string[] | null {
  const keys: string[] = [];
  let segmentStart = 0;
  const push = (end: number) => {
    const segment = body.slice(segmentStart, end).trim();
    if (segment) keys.push(/^(?:\.\.\.|["'`]?([\w$-]+)["'`]?)/.exec(segment)?.[1] ?? segment);
    segmentStart = end + 1;
  };
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string;
    if (char === '"' || char === "'" || char === "`") {
      const end = skipString(body, index);
      if (end === -1 || (char !== "`" && /[<\n]/.test(body.slice(index, end)))) return null;
      index = end;
    } else if (OPENERS[char]) {
      const end = closingIndex(body, index);
      if (end === -1) break;
      index = end - 1;
    } else if (char === ",") {
      push(index);
    }
  }
  push(body.length);
  return keys;
}

/**
 * Finds `<Variants ... variants={{ a: ..., b: ... }}>` slots in Svelte or JSX source. This is a textual scan, not a
 * parse: it reads the tag's `slot` attribute and counts the top-level keys of the `variants` object literal. A slot
 * whose variants are not an object literal is reported with `variants: null`, and callers treat it as open.
 */
export function findVariantsSlots(source: string): FoundSlot[] {
  const slots: FoundSlot[] = [];
  for (const match of source.matchAll(/<Variants(?=[\s/>])/g)) {
    const tagStart = match.index ?? 0;
    // The tag ends at the first ">" outside braces and strings.
    let tagEnd = source.length;
    for (let index = tagStart + match[0].length; index < source.length; index += 1) {
      const char = source[index] as string;
      if (char === "{") {
        const end = closingIndex(source, index);
        if (end === -1) break;
        index = end - 1;
      } else if (char === '"' || char === "'") {
        const end = skipString(source, index);
        if (end === -1) break;
        index = end;
      } else if (char === ">") {
        tagEnd = index;
        break;
      }
    }
    const tag = source.slice(tagStart, tagEnd);
    const attribute = /\bvariants\s*=\s*\{/.exec(tag);
    // Shorthand (`{variants}`) and spread attributes hold variants this scan cannot see.
    if (!attribute && !/\{\s*(?:variants\s*\}|\.\.\.)/.test(tag)) continue;
    const expressionStart = attribute ? attribute.index + attribute[0].length - 1 : 0;
    const expressionEnd = attribute ? closingIndex(tag, expressionStart) : -1;
    const expression = expressionEnd === -1 ? "" : tag.slice(expressionStart + 1, expressionEnd - 1).trim();
    const literal = expression.startsWith("{") && closingIndex(expression, 0) === expression.length;
    slots.push({
      slot: /\bslot\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*["'`]([^"'`]*)["'`]\s*\})/.exec(tag)?.slice(1).find((value) => value !== undefined) ?? null,
      variants: literal ? topLevelKeys(expression.slice(1, -1)) : null,
      line: source.slice(0, tagStart).split("\n").length,
    });
  }
  return slots;
}

async function sourceFiles(directory: string, found: string[] = []): Promise<string[]> {
  let listing;
  try {
    listing = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") return found;
    throw error;
  }
  for (const entry of listing.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && !entry.name.startsWith(".")) await sourceFiles(path, found);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

/** Where an import specifier in `file` points on disk, for the forms this check understands; null for a package. */
function resolveSpecifier(projectRoot: string, file: string, specifier: string): string | null {
  if (specifier.startsWith("./") || specifier.startsWith("../")) return resolve(dirname(file), specifier);
  if (specifier.startsWith("$lib/")) return join(projectRoot, "src/lib", specifier.slice("$lib/".length));
  if (specifier.startsWith("src/")) return join(projectRoot, specifier);
  if (specifier.startsWith("@/") || specifier.startsWith("~/")) return join(projectRoot, "src", specifier.slice(2));
  return null;
}

/** What is wrong with the pictures of the brands, once a plugin says which size each type has. */
async function checkPictures(projectRoot: string, directory: string, brands: readonly Brand[], installed: Awaited<ReturnType<typeof pluginsOfProject>>): Promise<Problem[]> {
  const types = installed.flatMap(({ read }) => (read.status === "ok" ? read.plugin.assets.map((type) => ({ ...type, plugin: read.plugin.title })) : []));
  if (types.length === 0) return [];
  const problems: Problem[] = [];
  const known = [...new Set(types.map(({ id }) => id))];
  // A plugin that cannot be read may be the one that knows a type.
  const complete = installed.every(({ read }) => read.status === "ok");
  for (const brand of brands) {
    for (const type of complete ? Object.keys(brand.assets).filter((id) => !known.includes(id)) : []) {
      problems.push({ code: "asset_type", message: printable(`${ASSETS_FILE_NAME}: ${brand.id}: assets.${type}: no plugin that is on has this asset type. They have: ${known.join(", ")}.`), filePath: `${directory}/${ASSETS_FILE_NAME}` });
    }
    for (const { field, path } of assetFilePaths(brand)) {
      const at = `${ASSETS_FILE_NAME}: ${brand.id}: ${field}`;
      try {
        const size = await measureProjectPicture(projectRoot, path);
        for (const type of types.filter(({ id }) => id === field.split(".")[1])) {
          if (size === null || (size.vector ? Math.abs(size.width / size.height - type.width / type.height) < 0.01 : size.width === type.width && size.height === type.height)) continue;
          problems.push({ code: "asset_size", message: printable(`${at}: the picture is ${size.width} × ${size.height}, and ${type.title} of ${type.plugin} is ${type.width} × ${type.height}. It is shown at the size of ${type.title}.`), filePath: path });
        }
      } catch (error) {
        problems.push({ code: "assets_invalid", message: printable(`${at}: ${(error as Error).message}`), filePath: `${directory}/${ASSETS_FILE_NAME}` });
      }
    }
  }
  return problems;
}

/**
 * What stands between the project and a clean hand-off:
 * - `open_variants`: a `<Variants>` slot in a frame or under `src/` still has more than one variant;
 * - `frame_imported_by_app`: a file outside the frames directory imports a frame or anything else in that directory;
 * - `frame_only_import`: a frame imports something that does not work in a frame (`$app/*`, private env, server code);
 * - `invalid_frame_name`: a `.frame.` file whose name or place breaks the naming rules;
 * - `layout_invalid`: `designplane.json` does not match its schema;
 * - `plugin_invalid`: the manifest of a plugin that is on cannot be read;
 * - `assets_invalid`: `assets.json` does not match its schema, or names a file outside the project or one that
 *   cannot be shown;
 * - `asset_type`: a brand has an asset of a type that no plugin that is on has;
 * - `asset_size`: a picture has another size than its asset type has in a plugin that is on.
 *
 * Slots and imports are found by a textual scan (see {@link findVariantsSlots}), which is enough for a gate that an
 * agent or CI runs often; it does not build the app.
 */
export async function checkProject(projectRoot: string, framesDirectory?: string, pluginsFile: string = pluginsRegistryFile()): Promise<CheckResult> {
  const directory = normaliseFramesDirectory(framesDirectory);
  const framesRoot = join(projectRoot, directory);
  const problems: Problem[] = [];

  const scan = await scanFrames(projectRoot, directory);
  for (const { filePath, reason } of scan.invalid) problems.push({ code: "invalid_frame_name", message: reason, filePath });
  for (const frame of scan.frames) {
    for (const warning of frame.warnings) problems.push({ code: "frame_only_import", message: warning, filePath: frame.filePath });
  }

  const layout = await readLayoutFile(projectRoot, directory);
  if (layout.status === "invalid") {
    problems.push({ code: "layout_invalid", message: `${layout.message} Delete the file to rebuild it from the frames on disk.`, filePath: `${directory}/designplane.json` });
  }

  const installed = await pluginsOfProject(projectRoot, pluginsFile);
  for (const { name, read } of installed) {
    if (read.status === "ok") continue;
    const reason = read.status === "missing" ? "plugin.json is missing. Add the plugin again." : read.message;
    problems.push({ code: "plugin_invalid", message: `Plugin ${name}: ${reason}`, filePath: null });
  }
  if (installed.length > 0) {
    const assets = await readAssetsFile(projectRoot, directory);
    if (assets.status === "ok") problems.push(...await checkPictures(projectRoot, directory, assets.assets.brands, installed));
    else problems.push({
      code: "assets_invalid", filePath: `${directory}/${ASSETS_FILE_NAME}`,
      message: assets.status === "invalid" ? assets.message : `There is no ${ASSETS_FILE_NAME} in ${directory}.`,
    });
  }

  const files = new Set([...(await sourceFiles(join(projectRoot, "src"))), ...(await sourceFiles(framesRoot))]);
  for (const file of files) {
    if ((await stat(file)).size > MAX_SCANNED_BYTES) continue;
    const source = await readFile(file, "utf8");
    const filePath = toPosix(relative(projectRoot, file));
    for (const slot of findVariantsSlots(source)) {
      if (slot.variants !== null && slot.variants.length <= 1) continue;
      const name = slot.slot ? `Slot ${JSON.stringify(slot.slot)}` : "A Variants slot";
      problems.push({
        code: "open_variants",
        message: slot.variants
          ? `${name} (line ${slot.line}) still has ${slot.variants.length} variants: ${slot.variants.join(", ")}. Keep the chosen one and delete the rest.`
          : `${name} (line ${slot.line}) does not list its variants as an object literal, so it counts as undecided.`,
        filePath,
      });
    }
    if (isInside(framesRoot, file)) continue;
    for (const { specifier } of scanImports(source)) {
      const target = resolveSpecifier(projectRoot, file, specifier);
      if (target && isInside(framesRoot, target)) {
        problems.push({ code: "frame_imported_by_app", message: `Imports ${JSON.stringify(specifier)} from the frames directory. Promote the frame first: app code must not depend on ${directory}/.`, filePath });
      }
    }
  }

  return { ok: problems.length === 0, problems };
}
