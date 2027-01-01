import { z } from "zod";
import { layoutFileSchema, screenPathSchema, type LayoutFile } from "./contract.js";

/**
 * A screen as a layout write gives it. `path` left out keeps the path the screen has; `null` takes the path away.
 * Null is never stored.
 */
export const layoutWriteScreenSchema = layoutFileSchema.shape.screens.element.extend({ path: screenPathSchema.nullable().optional() });

/** The body of `POST /layout`: a layout whose screens are merged into the stored ones by name. */
export const layoutWriteSchema = layoutFileSchema.extend({ screens: z.array(layoutWriteScreenSchema) });
export type LayoutWrite = z.infer<typeof layoutWriteSchema>;

/** The write that stores exactly this layout: a screen without a path is sent as one whose path is taken away. */
export function layoutWriteOf(layout: LayoutFile): LayoutWrite {
  return { ...layout, screens: layout.screens.map((screen) => ({ ...screen, path: screen.path ?? null })) };
}

/**
 * The layout a write leads to. The screens it names come first, in its order, each with its own path, or the stored
 * one when it gives none; the stored screens it does not name follow unchanged. Everything else is as written.
 */
export function mergeLayoutWrite(stored: LayoutFile | null, write: LayoutWrite): LayoutFile {
  const before = new Map((stored?.screens ?? []).map((screen) => [screen.name, screen]));
  const named = new Set(write.screens.map(({ name }) => name));
  const screens: LayoutFile["screens"] = write.screens.map(({ path, ...screen }) => {
    const kept = path === undefined ? before.get(screen.name)?.path : path;
    return { ...screen, ...(kept === undefined || kept === null ? {} : { path: kept }) };
  });
  return { ...write, screens: [...screens, ...(stored?.screens ?? []).filter(({ name }) => !named.has(name))] };
}
