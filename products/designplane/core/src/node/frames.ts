import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { FRAME_FILE_PATTERN, FRAME_ROUTE_PREFIX, frameIdSchema, type Frame } from "../contract.js";
import { errnoCode } from "./errors.js";
import { frameImportWarning, scanImports } from "./imports.js";
import { normaliseFramesDirectory } from "./paths.js";

/** The screen of a frame file that sits directly in the frames directory. */
export const TOP_LEVEL_SCREEN = "_";

const SCREEN_DIRECTORY_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const EXTENSION_FRAMEWORK = { svelte: "svelte", tsx: "react", jsx: "react" } as const;

export type FrameExtension = keyof typeof EXTENSION_FRAMEWORK;
export type FrameFramework = Frame["framework"];

/** The default file extension for a framework's new frames. */
export function defaultExtension(framework: FrameFramework): FrameExtension {
  return framework === "svelte" ? "svelte" : "tsx";
}

interface ParsedFramePath {
  readonly id: string;
  readonly screen: string;
  readonly name: string;
  readonly extension: FrameExtension;
}

/** Splits a path under the frames directory (forward slashes) into its frame parts, or null when it names no frame. */
export function parseFramePath(relativePath: string): ParsedFramePath | null {
  const parts = relativePath.split("/");
  if (parts.length < 1 || parts.length > 2) return null;
  const match = FRAME_FILE_PATTERN.exec(parts.at(-1) as string);
  if (!match?.groups) return null;
  const screen = parts.length === 2 ? (parts[0] as string) : TOP_LEVEL_SCREEN;
  if (parts.length === 2 && !SCREEN_DIRECTORY_PATTERN.test(screen)) return null;
  const name = match.groups.name as string;
  return { id: `${screen}/${name}`, screen, name, extension: match.groups.ext as FrameExtension };
}

/** `landing/hero.frame.svelte` → `landing/hero`; `hero.frame.tsx` → `_/hero`; null for anything that is not a frame file. */
export function frameIdFromPath(relativePath: string): string | null {
  return parseFramePath(relativePath)?.id ?? null;
}

/** The path under the frames directory of frame `id` with `extension`. Throws for an id the contract does not allow. */
export function framePathFromId(id: string, extension: FrameExtension): string {
  const [screen, name] = frameIdSchema.parse(id).split("/") as [string, string];
  const file = `${name}.frame.${extension}`;
  return screen === TOP_LEVEL_SCREEN ? file : `${screen}/${file}`;
}

/** Warnings for the imports of a frame's source that will not work in a frame. */
export function frameWarnings(source: string): string[] {
  const warnings = new Set<string>();
  for (const { specifier } of scanImports(source)) {
    const warning = frameImportWarning(specifier);
    if (warning) warnings.add(warning);
  }
  return [...warnings];
}

export function describeFrame(framesDirectory: string, parsed: ParsedFramePath, source: string): Frame {
  return {
    id: parsed.id,
    screen: parsed.screen,
    name: parsed.name,
    framework: EXTENSION_FRAMEWORK[parsed.extension],
    filePath: `${framesDirectory}/${framePathFromId(parsed.id, parsed.extension)}`,
    urlPath: `${FRAME_ROUTE_PREFIX}${parsed.id}`,
    warnings: frameWarnings(source),
  };
}

export interface FrameScan {
  readonly frames: Frame[];
  /** Project-relative paths that look like frame files but break the naming rules, or repeat another frame's id. */
  readonly invalid: { filePath: string; reason: string }[];
}

async function entries(directory: string) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") return [];
    throw error;
  }
}

/** Walks the frames directory (two levels: screens, then frame files) and reports frames and badly named files. */
export async function scanFrames(projectRoot: string, framesDirectory?: string): Promise<FrameScan> {
  const directory = normaliseFramesDirectory(framesDirectory);
  const root = join(projectRoot, directory);
  const frames = new Map<string, Frame>();
  const invalid: FrameScan["invalid"] = [];

  const visit = async (relativeDirectory: string, depth: number): Promise<void> => {
    const listing = (await entries(join(root, relativeDirectory))).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of listing) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !entry.name.startsWith(".")) await visit(relativePath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.includes(".frame.")) continue;
      const filePath = `${directory}/${relativePath}`;
      const parsed = parseFramePath(relativePath);
      if (!parsed) {
        invalid.push({
          filePath,
          reason: depth > 1
            ? "A frame sits in the frames directory or one screen folder below it, not deeper."
            : "A frame is named <name>.frame.svelte, .frame.tsx or .frame.jsx with a lower-case name of letters, digits and hyphens, in a screen folder named the same way.",
        });
        continue;
      }
      if (frames.has(parsed.id)) {
        invalid.push({ filePath, reason: `Another file already provides frame ${parsed.id}.` });
        continue;
      }
      let source: string;
      try {
        source = await readFile(join(root, relativePath), "utf8");
      } catch (error) {
        // Deleted between the listing and the read.
        if (errnoCode(error) === "ENOENT") continue;
        throw error;
      }
      frames.set(parsed.id, describeFrame(directory, parsed, source));
    }
  };

  await visit("", 0);
  return { frames: [...frames.values()].sort((a, b) => a.id.localeCompare(b.id)), invalid };
}

/** Every frame under the frames directory, sorted by id. A missing directory has no frames. */
export async function discoverFrames(projectRoot: string, framesDirectory?: string): Promise<Frame[]> {
  return (await scanFrames(projectRoot, framesDirectory)).frames;
}
