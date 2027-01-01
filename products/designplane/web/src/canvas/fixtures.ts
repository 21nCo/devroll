/** Sample data shared by the tests. */
import type { Frame, LayoutFile, SlotState } from "@designplane/core";
import type { Thread } from "@devroll/iteration";
import type { TileSpec } from "./layout";

export function frame(id: string, overrides: Partial<Frame> = {}): Frame {
  const [screen = "_", name = id] = id.split("/");
  return { id, screen, name, framework: "svelte", filePath: `src/design/${id}.frame.svelte`, urlPath: `/__designplane/frame/${id}`, warnings: [], ...overrides };
}

export function layoutFile(overrides: Partial<LayoutFile> = {}): LayoutFile {
  return { schemaVersion: 1, widths: [390, 768, 1440], screens: [], routes: [], tiles: {}, ...overrides };
}

export function slot(name: string, variants: string[], defaultVariant = variants[0] ?? "a", activeVariant = defaultVariant): SlotState {
  return { slot: name, variants, defaultVariant, activeVariant };
}

export function tileSpec(overrides: Partial<TileSpec> = {}): TileSpec {
  return {
    id: "landing/hero@1440", kind: "frame", sourceId: "landing/hero", frameId: "landing/hero", filePath: "src/design/landing/hero.frame.svelte",
    name: "hero", urlPath: "/__designplane/frame/landing/hero", width: 1440, variants: {}, variantLabel: null, ...overrides,
  };
}

export function thread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    schemaVersion: 1, id, kind: "comment", title: "", status: "open", anchor: null, choice: null, messages: [], agent: null,
    claim: null, lastTurnId: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...overrides,
  };
}

export function anchor(tileId: string, frameId: string | null, width: number, x = 10, y = 20): NonNullable<Thread["anchor"]> {
  return {
    pageUrl: "http://localhost:5173/page",
    target: { selector: "h1", textExcerpt: "Title", boundingBox: { x, y, width: 100, height: 40 }, sourceLocation: null },
    activeVariants: {},
    viewportWidth: width,
    surface: { tileId, frameId, filePath: null },
  };
}
