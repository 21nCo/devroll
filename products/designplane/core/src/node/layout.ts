import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { DEFAULT_WIDTHS, DESIGNPLANE_SCHEMA_VERSION, LAYOUT_FILE_NAME, layoutFileSchema, normaliseScreenPath, screenTileId, type Frame, type LayoutFile } from "../contract.js";
import { errnoCode } from "./errors.js";
import { normaliseFramesDirectory, refuseSymlink, resolveInside, writeFileAtomic } from "./paths.js";

export type LayoutRead =
  | { readonly status: "ok"; readonly layout: LayoutFile }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly message: string };

function layoutPath(projectRoot: string, framesDirectory?: string): string {
  return join(projectRoot, normaliseFramesDirectory(framesDirectory), LAYOUT_FILE_NAME);
}

/** Reads `designplane.json`, saying whether it is missing or does not match the schema. */
export async function readLayoutFile(projectRoot: string, framesDirectory?: string): Promise<LayoutRead> {
  let text: string;
  try {
    text = await readFile(layoutPath(projectRoot, framesDirectory), "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") return { status: "missing" };
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { status: "invalid", message: `${LAYOUT_FILE_NAME} is not valid JSON.` };
  }
  const parsed = layoutFileSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { status: "invalid", message: `${LAYOUT_FILE_NAME} does not match the layout schema${issue ? ` (${issue.path.join(".") || "root"}: ${issue.message})` : ""}.` };
  }
  return { status: "ok", layout: parsed.data };
}

/** The stored layout, or null when the file is missing or invalid. The file is safe to delete, so neither is an error. */
export async function readLayout(projectRoot: string, framesDirectory?: string): Promise<LayoutFile | null> {
  const read = await readLayoutFile(projectRoot, framesDirectory);
  return read.status === "ok" ? read.layout : null;
}

/**
 * Makes a layout agree with the frames on disk: unknown frame ids are dropped, missing frames are appended to their
 * screen (new screens at the end), empty screens and tile entries of frames that are gone are removed, and widths fall
 * back to `defaultWidths` when there is no layout.
 */
export function normaliseLayout(layout: LayoutFile | null, frames: readonly Frame[], defaultWidths: readonly number[] = DEFAULT_WIDTHS): LayoutFile {
  const known = new Map(frames.map((frame) => [frame.id, frame]));
  const placed = new Set<string>();
  const screens: LayoutFile["screens"] = [];
  const byName = new Map<string, LayoutFile["screens"][number]>();

  for (const screen of layout?.screens ?? []) {
    let target = byName.get(screen.name);
    if (!target) {
      target = {
        name: screen.name,
        ...(screen.title === undefined ? {} : { title: screen.title }),
        ...(screen.path === undefined ? {} : { path: normaliseScreenPath(screen.path) }),
        frames: [],
      };
      byName.set(screen.name, target);
      screens.push(target);
    }
    for (const id of screen.frames) {
      // A frame belongs to the screen its path gives it; a stale entry under another screen is dropped.
      if (known.get(id)?.screen !== screen.name || placed.has(id)) continue;
      placed.add(id);
      target.frames.push(id);
    }
  }
  for (const frame of frames) {
    if (placed.has(frame.id)) continue;
    let target = byName.get(frame.screen);
    if (!target) {
      target = { name: frame.screen, frames: [] };
      byName.set(frame.screen, target);
      screens.push(target);
    }
    placed.add(frame.id);
    target.frames.push(frame.id);
  }

  const routes = layout?.routes ?? [];
  const shown = screens.filter((screen) => screen.frames.length > 0);
  const tileIds = new Set<string>([...known.keys(), ...routes.map((route) => route.id), ...shown.map((screen) => screenTileId(screen.name))]);
  return {
    schemaVersion: DESIGNPLANE_SCHEMA_VERSION,
    widths: layout?.widths ?? [...defaultWidths],
    screens: shown,
    routes,
    tiles: Object.fromEntries(Object.entries(layout?.tiles ?? {}).filter(([id]) => tileIds.has(id))),
  };
}

/**
 * The frames of one screen in the order its whole page shows them: the layout's order, then the frames the layout
 * does not list, by id. Empty for a screen without frames.
 */
export function screenFrames(layout: LayoutFile | null, frames: readonly Frame[], screen: string): Frame[] {
  const byId = new Map(frames.map((frame) => [frame.id, frame]));
  const ids = normaliseLayout(layout, frames).screens.find(({ name }) => name === screen)?.frames ?? [];
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/** Writes `designplane.json` atomically. Only the daemon calls this. */
export async function writeLayout(projectRoot: string, framesDirectory: string | undefined, layout: LayoutFile): Promise<void> {
  const path = layoutPath(projectRoot, framesDirectory);
  await refuseSymlink(path, "layout file");
  await resolveInside(projectRoot, relative(projectRoot, path), "layout file");
  await writeFileAtomic(path, `${JSON.stringify(layoutFileSchema.parse(layout), null, 2)}\n`);
}
