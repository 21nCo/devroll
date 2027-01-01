import { normaliseScreenPath, screenTileId, type LayoutFile } from "@designplane/core";
import type { Thread } from "@devroll/iteration";
import { anchorAsset, anchorFrameId, anchorTileId } from "./comment";
import { ROUTES_GROUP, screenPathOf, tileId, type CanvasLayout, type GroupPlan, type TileSpec } from "./layout";

export const PAGE_VIEWS = [
  { value: "design", label: "Design" }, { value: "live", label: "Live" }, { value: "both", label: "Side by side" },
] as const;
export type PageView = (typeof PAGE_VIEWS)[number]["value"];

export function readPageViews(stored: string): Record<string, PageView> {
  const parsed: unknown = JSON.parse(stored);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter(([, view]) => PAGE_VIEWS.some(({ value }) => value === view)));
}

export function screenOfLive(sourceId: string): string | null {
  return sourceId.startsWith("live:") ? sourceId.slice("live:".length) : null;
}

export function chatPlaceOf(sourceId: string): string {
  const screen = screenOfLive(sourceId);
  return screen === null ? sourceId : screenTileId(screen);
}

export function threadPlace(thread: Pick<Thread, "anchor">): string | null {
  const tile = anchorTileId(thread);
  const separator = tile?.lastIndexOf("@") ?? -1;
  return anchorAsset(thread) ?? anchorFrameId(thread) ?? (tile !== null && separator > 0 ? chatPlaceOf(tile.slice(0, separator)) : null);
}

export function liveTile(group: GroupPlan, path: string, width: number): TileSpec {
  const sourceId = `live:${group.id}`;
  return {
    id: tileId(sourceId, width), kind: "route", sourceId, frameId: null, filePath: null,
    name: group.title, urlPath: path, width, variants: {}, variantLabel: null,
  };
}

/** The whole page uses a composite block when there is one, or the only frame of a single-frame screen. */
export function pageBlock(group: GroupPlan) {
  return group.frames.find(({ screen }) => screen !== null) ?? (group.frames.length === 1 ? group.frames[0] : undefined);
}

/** Design screens and live-only routes share one list, ordered by path. */
export function withPages(groups: readonly GroupPlan[], layout: LayoutFile | null, views: Readonly<Record<string, PageView>>): GroupPlan[] {
  const taken = new Set<string>();
  const pages: { path: string | null; group: GroupPlan }[] = [];
  for (const group of groups) {
    if (group.id === ROUTES_GROUP) continue;
    const path = screenPathOf(layout, group.id);
    const view = views[group.id] ?? "design";
    const block = pageBlock(group);
    if (path !== null) taken.add(normaliseScreenPath(path));
    if (path === null || view === "design" || !block) {
      pages.push({ path, group });
      continue;
    }
    const design = block.rows[0] ?? [];
    const row = design.flatMap((spec) => {
      const live = liveTile(group, path, spec.width);
      return view === "live" ? [live] : [{ ...spec, paired: true }, live];
    });
    const rows = view === "live" ? [row] : [row, ...block.rows.slice(1)];
    const page = { ...block, rows, ...(view === "live" ? { variantSlot: null, moreCount: 0 } : {}) };
    pages.push({ path, group: { ...group, frames: group.frames.map((plan) => plan === block ? page : plan) } });
  }
  for (const plan of groups.find(({ id }) => id === ROUTES_GROUP)?.frames ?? []) {
    if (!plan.route) continue;
    const path = plan.route.urlPath;
    // A saved route with its own query or fragment still points to a different page.
    if (!/[?#]/.test(path) && taken.has(normaliseScreenPath(path))) continue;
    pages.push({ path, group: { id: `route:${plan.sourceId}`, title: path, frames: [plan] } });
  }
  return pages
    .sort((a, b) => Number(a.path === null) - Number(b.path === null) || (a.path ?? "").localeCompare(b.path ?? ""))
    .map(({ group }) => group);
}

export interface FullVisit {
  /** The design block or saved route, when the path has one. */
  sourceId: string | null;
  /** The design row the owner opened, including its variant. */
  tileId: string | null;
  title: string;
  path: string | null;
  view: PageView;
}

export function fullPageTiles(
  visit: FullVisit,
  groups: readonly GroupPlan[],
  width: number,
): TileSpec[] {
  const group = groups.find(({ frames }) => frames.some(({ sourceId }) => sourceId === visit.sourceId));
  const plan = group?.frames.find(({ sourceId }) => sourceId === visit.sourceId);
  const design = plan?.rows.flat().find(({ id }) => id === visit.tileId) ?? plan?.rows[0]?.[0];
  let shown: TileSpec[];
  if (visit.view === "design" && design) shown = [design];
  else if (visit.path !== null) {
    const live = design?.kind === "route"
      ? { ...design, urlPath: visit.path }
      : group ? liveTile(group, visit.path, width) : {
        id: "", kind: "route" as const, sourceId: `preview:${visit.path}`, frameId: null, filePath: null,
        name: visit.title, urlPath: visit.path, width, variants: {}, variantLabel: null,
      };
    shown = visit.view === "both" && design && design.kind !== "route" ? [{ ...design, paired: true }, live] : [live];
  } else shown = design ? [design] : [];

  const room = Math.max(0, width - (shown.length - 1) * FULL_PAGE_GAP);
  return shown.map((spec, index) => ({
    ...spec,
    id: `${spec.sourceId}@full${spec.variantLabel ? `~${spec.variantLabel}` : ""}`,
    width: Math.max(1, index === 0 ? Math.floor(room / shown.length) : Math.ceil(room / shown.length)),
  }));
}

const FULL_PAGE_GAP = 12;
const FULL_PAGE_LABEL = 28;

/** Each page gets a real browser viewport, so sticky elements and viewport units work at full width. */
export function placeFullPages(specs: readonly TileSpec[], height: number): CanvasLayout {
  let x = 0;
  const headerHeight = specs.length > 1 ? FULL_PAGE_LABEL : 0;
  const tiles = specs.map((spec) => {
    const box = { spec, x, y: 0, width: spec.width, height, headerHeight, pageHeight: Math.max(0, height - headerHeight) };
    x += spec.width + FULL_PAGE_GAP;
    return box;
  });
  return { groups: [], frames: [], tiles, bounds: { x: 0, y: 0, width: Math.max(0, x - FULL_PAGE_GAP), height } };
}
