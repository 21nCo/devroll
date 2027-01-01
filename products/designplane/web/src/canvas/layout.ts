/**
 * Automatic placement of tiles on the canvas: one group per screen, in it a block for the whole screen and one per
 * frame, one row per variant.
 */
import {
  DEFAULT_WIDTHS, DESIGNPLANE_SCHEMA_VERSION, normaliseScreenPath, SCREEN_PATH_MAX_LENGTH, screenPathSchema, screenTileId, screenUrlPath,
  type Frame, type LayoutFile, type PluginIcon, type PluginMark, type RouteTile, type SlotState,
} from "@designplane/core";
import { linesOf, longestWord } from "../lib/text.svelte";
import type { Rect } from "./view";

export const MAX_TILES_PER_FRAME = 12;
export const MIN_TILE_HEIGHT = 48;
export const MAX_TILE_HEIGHT = 4000;
export const DEFAULT_TILE_HEIGHT = 640;
export const ROUTES_GROUP = "__routes";

/**
 * All are multiples of 4. The gaps are canvas units, so they shrink with the zoom. The title and header rows hold
 * text that keeps its size on screen, so they are screen pixels: `placeCanvas` gives each one that many pixels at the
 * zoom it lays out for, and no label can run into the row below it at any zoom.
 */
const MIN_GROUP_GAP_PX = 192;
const GROUP_LINE_POSITION = 0.55;
const NOTE_LINE = 18;
/** In screen pixels: a line of a phone's name, the sign before a name and before a finding with its gap, the buttons beside a name. */
const NAME_LINE = 13.2;
const NAME_SIGN = 22;
const FINDING_SIGN = 18;
const NAME_BUTTONS = 92;
const LABEL_GAP = 8;
export const METRICS = { groupGap: 800, groupTitle: 44, frameHeader: 32, frameGap: 72, tileHeader: 28, tileGap: 40, rowGap: 24 } as const;

export interface TileSpec {
  /** Stable across reloads: `<frame, route or screen id>@<width>`, plus `~<variant>` on a variant row. */
  id: string;
  kind: "frame" | "route" | "screen" | "place" | "asset";
  /** The frame id, the route id, `screen:<name>` for a screen's whole page, or `place:<plugin>/<place>/<brand>`. */
  sourceId: string;
  frameId: string | null;
  filePath: string | null;
  /** Frame name, route title or screen title. */
  name: string;
  urlPath: string;
  width: number;
  /** Every slot of the frame with the variant this tile shows; empty until the frame has reported its slots. */
  variants: Record<string, string>;
  /** Set on the rows of a frame that has a slot with several variants. */
  variantLabel: string | null;
  /** Identifies the design tile paired with a live tile at the same width. */
  paired?: boolean;
  /** Set on a tile of a plugin's place. */
  place?: PlaceTile;
  asset?: { title: string; height: number; theme: "light" | "dark"; plugin: string; brand: string; type: string; revision: string; /** Set while the marks are shown. */ marks?: readonly PluginMark[] };
  /** Minimum distance in screen pixels between this label and the next. */
  labelWidth?: number;
}

export interface PlaceTile {
  /** The plugin's title. */
  plugin: string;
  pluginName: string;
  brand: string;
  /** The asset type it is about. */
  about: string;
  title: string;
  icon?: PluginIcon;
  /** The height `plugin.json` names; a longer page is cut off there. */
  height: number;
  /** Corner radius of the place's window. */
  corners: number;
  /** What goes wrong here with the brand's files. */
  finding?: string;
  /** Changes when the page has to be loaded again: with the plugin's copy, the brand or one of its pictures. */
  revision: string;
}

export interface VariantSlot { slot: string; variants: string[]; defaultVariant: string }

export interface FramePlan {
  sourceId: string;
  frame: Frame | null;
  route: RouteTile | null;
  /** Set on the block that shows a screen whole: every frame of the screen on one page, in the layout's order. */
  screen: { name: string; title: string; frameCount: number } | null;
  /** Set on the block of a plugin's place. */
  place?: { title: string };
  scene?: { icon: PluginIcon };
  board?: true;
  /** Whether the frame can change places with the frame shown above or below it in its screen. */
  move: { up: boolean; down: boolean } | null;
  /** The first slot with more than one variant, if any. */
  variantSlot: VariantSlot | null;
  rows: TileSpec[][];
  /** Tiles left out to stay under the per-frame limit. */
  moreCount: number;
}

interface BrandGroup { id: string; color: string; notices: string[] }
export interface GroupPlan { id: string; title: string; frames: FramePlan[]; brand?: BrandGroup }

export interface TileBox extends Rect {
  spec: TileSpec;
  /** Height of the label row above the page, in canvas units. */
  headerHeight: number;
  /** Height of the page area under the header. */
  pageHeight: number;
}
export interface FrameBox extends Rect { plan: FramePlan; /** Height of the header row, in canvas units. */ headerHeight: number }
export interface GroupBox extends Rect { id: string; title: string; /** Height of the title row, in canvas units. */ titleHeight: number; lineY: number | null; brand?: BrandGroup }
export interface CanvasLayout { groups: GroupBox[]; frames: FrameBox[]; tiles: TileBox[]; bounds: Rect }

export interface PlanInput {
  frames: readonly Frame[];
  layout: LayoutFile | null;
  /** Slots each frame reported, by frame id. */
  slots: Readonly<Record<string, readonly SlotState[] | undefined>>;
  /** Show only this frame, route or whole screen, with every tile. */
  focus?: string | null;
  /** The variant the owner last looked at, by slot. A whole screen shows it where the slot has it. */
  choice?: Readonly<Record<string, string>>;
}

export function tileId(sourceId: string, width: number, variant: string | null = null): string {
  return variant === null ? `${sourceId}@${width}` : `${sourceId}@${width}~${variant}`;
}

function uniqueSorted(widths: readonly number[]): number[] {
  return [...new Set(widths)].sort((a, b) => a - b);
}

/** Widths for a frame or route: its own override, else the layout's, else the defaults. */
export function widthsFor(layout: LayoutFile | null, sourceId: string): number[] {
  return uniqueSorted(layout?.tiles[sourceId]?.widths ?? layout?.widths ?? DEFAULT_WIDTHS);
}

export function isHidden(layout: LayoutFile | null, sourceId: string): boolean {
  return layout?.tiles[sourceId]?.hidden === true;
}

export function firstVariantSlot(slots: readonly SlotState[] | undefined): VariantSlot | null {
  const slot = slots?.find(({ variants }) => variants.length > 1);
  return slot ? { slot: slot.slot, variants: [...slot.variants], defaultVariant: slot.defaultVariant } : null;
}

/** Rows of one frame: the default variant at every width, then each other variant at the widest width. */
export function frameRows(frame: Frame, widths: readonly number[], slots: readonly SlotState[] | undefined): { rows: TileSpec[][]; variantSlot: VariantSlot | null } {
  const variantSlot = firstVariantSlot(slots);
  const defaults: Record<string, string> = {};
  for (const slot of slots ?? []) defaults[slot.slot] = slot.defaultVariant;
  const spec = (width: number, variant: string | null): TileSpec => ({
    id: tileId(frame.id, width, variant),
    kind: "frame",
    sourceId: frame.id,
    frameId: frame.id,
    filePath: frame.filePath,
    name: frame.name,
    urlPath: frame.urlPath,
    width,
    variants: variantSlot && variant !== null ? { ...defaults, [variantSlot.slot]: variant } : { ...defaults },
    variantLabel: variantSlot ? (variant ?? variantSlot.defaultVariant) : null,
  });
  const rows: TileSpec[][] = [widths.map((width) => spec(width, null))];
  const widest = widths[widths.length - 1];
  if (variantSlot && widest !== undefined) {
    for (const variant of variantSlot.variants) {
      if (variant !== variantSlot.defaultVariant) rows.push([spec(widest, variant)]);
    }
  }
  return { rows, variantSlot };
}

/** The current choice, falling back to the default when a variant was removed. */
export function shownVariant(slot: VariantSlot, choice: Readonly<Record<string, string>>): string {
  const wanted = choice[slot.slot];
  return wanted !== undefined && slot.variants.includes(wanted) ? wanted : slot.defaultVariant;
}

export function variantTile(spec: TileSpec, slot: VariantSlot, variant: string, width = spec.width): TileSpec {
  return {
    ...spec, width, id: tileId(spec.sourceId, width, variant === slot.defaultVariant ? null : variant),
    variants: { ...spec.variants, [slot.slot]: variant }, variantLabel: variant,
  };
}

/** A frame shows the selected variant at each width. The other variants are available in Compare. */
export function withVariantSwitches(groups: GroupPlan[], choice: Readonly<Record<string, string>>): GroupPlan[] {
  return groups.map((group) => ({
    ...group,
    frames: group.frames.map((plan) => {
      const slot = plan.variantSlot;
      if (!slot) return plan;
      const first = plan.rows[0] ?? [];
      const shown = shownVariant(slot, choice);
      const omitted = plan.moreCount + plan.rows.slice(1).flat().length;
      return {
        ...plan,
        rows: [first.map((tile) => variantTile(tile, slot, shown))],
        moreCount: Math.max(0, omitted - (slot.variants.length - 1)),
      };
    }),
  }));
}

/**
 * The variants a screen's whole page is asked for: the owner's choice for each slot its frames reported, where the
 * slot has that variant and it is not the default. A slot left out shows its default, so the page is not loaded
 * again each time a frame reports its slots.
 */
export function screenVariants(frames: readonly Frame[], slots: PlanInput["slots"], choice: Readonly<Record<string, string>> = {}): Record<string, string> {
  const variants: Record<string, string> = {};
  for (const frame of frames) {
    for (const slot of slots[frame.id] ?? []) {
      const chosen = choice[slot.slot];
      if (chosen !== undefined && chosen !== slot.defaultVariant && slot.variants.includes(chosen)) variants[slot.slot] = chosen;
    }
  }
  return variants;
}

/** Keeps the first `limit` tiles, row by row, and counts the rest. */
export function capRows(rows: readonly TileSpec[][], limit: number): { rows: TileSpec[][]; moreCount: number } {
  const kept: TileSpec[][] = [];
  let room = limit;
  let moreCount = 0;
  for (const row of rows) {
    const take = row.slice(0, Math.max(0, room));
    if (take.length > 0) kept.push(take);
    room -= take.length;
    moreCount += row.length - take.length;
  }
  return { rows: kept, moreCount };
}

function titleCase(name: string): string {
  if (name === "_") return "Frames";
  return name.replace(/[-_]+/g, " ").replace(/^./, (first) => first.toUpperCase());
}

/** Screens in the layout file's order, each with its frames in that order and then the frames the file does not list. */
function orderedScreens(frames: readonly Frame[], layout: LayoutFile | null): Map<string, { title: string; frames: Frame[] }> {
  const byId = new Map(frames.map((frame) => [frame.id, frame]));
  const placed = new Set<string>();
  const screens = new Map<string, { title: string; frames: Frame[] }>();
  const screen = (name: string, title?: string) => {
    let entry = screens.get(name);
    if (!entry) {
      entry = { title: title ?? titleCase(name), frames: [] };
      screens.set(name, entry);
    }
    return entry;
  };
  for (const listed of layout?.screens ?? []) {
    const entry = screen(listed.name, listed.title);
    for (const id of listed.frames) {
      const frame = byId.get(id);
      if (frame && !placed.has(id)) {
        entry.frames.push(frame);
        placed.add(id);
      }
    }
  }
  for (const frame of frames) {
    if (!placed.has(frame.id)) screen(frame.screen).frames.push(frame);
  }
  return screens;
}

/**
 * Screens in the layout file's order, then any frame the file does not list yet, then the app routes. A screen with
 * more than one frame starts with its whole page. Hidden frames, routes and whole pages are left out; the routes
 * group is always present so the add control has a place.
 */
export function planCanvas(input: PlanInput): GroupPlan[] {
  const { layout, slots, focus = null, choice = {} } = input;
  const screens = orderedScreens(input.frames, layout);

  const shown = (sourceId: string) => (focus === null ? !isHidden(layout, sourceId) : focus === sourceId);
  const limit = focus === null ? MAX_TILES_PER_FRAME : Number.POSITIVE_INFINITY;
  const groups: GroupPlan[] = [];
  for (const [name, entry] of screens) {
    const visible = entry.frames.filter((frame) => shown(frame.id));
    const frames = visible.map((frame, index): FramePlan => {
      const { rows, variantSlot } = frameRows(frame, widthsFor(layout, frame.id), slots[frame.id]);
      const move = focus === null ? { up: index > 0, down: index < visible.length - 1 } : null;
      return { sourceId: frame.id, frame, route: null, screen: null, move, variantSlot, ...capRows(rows, limit) };
    });
    const wholeId = screenTileId(name);
    if (entry.frames.length > 1 && shown(wholeId)) {
      const variants = screenVariants(entry.frames, slots, choice);
      const row = widthsFor(layout, wholeId).map((width): TileSpec => ({
        id: tileId(wholeId, width), kind: "screen", sourceId: wholeId, frameId: null, filePath: null,
        name: entry.title, urlPath: screenUrlPath(name), width, variants, variantLabel: null,
      }));
      const screen = { name, title: entry.title, frameCount: entry.frames.length };
      frames.unshift({ sourceId: wholeId, frame: null, route: null, screen, move: null, variantSlot: null, ...capRows([row], limit) });
    }
    if (frames.length > 0) groups.push({ id: name, title: entry.title, frames });
  }

  const routes = (layout?.routes ?? []).filter((route) => shown(route.id)).map((route): FramePlan => {
    const row = widthsFor(layout, route.id).map((width): TileSpec => ({
      id: tileId(route.id, width), kind: "route", sourceId: route.id, frameId: null, filePath: null,
      name: route.title || route.urlPath, urlPath: route.urlPath, width, variants: {}, variantLabel: null,
    }));
    return { sourceId: route.id, frame: null, route, screen: null, move: null, variantSlot: null, ...capRows([row], limit) };
  });
  if (focus === null || routes.length > 0) groups.push({ id: ROUTES_GROUP, title: "App routes", frames: routes });
  return groups;
}

export function clampTileHeight(height: number | undefined): number {
  if (height === undefined || !Number.isFinite(height)) return DEFAULT_TILE_HEIGHT;
  return Math.min(MAX_TILE_HEIGHT, Math.max(MIN_TILE_HEIGHT, Math.ceil(height)));
}

/** An asset that may be narrower than the note about its marks. */
export const isSmallAsset = (width: number): boolean => width < 600;
/** No less, in screen pixels, than a note about a mark is wide on the screen, with its sign and its edge. */
export const noteWidth = ({ label }: PluginMark): number => label.length * 8 + 40;

/** The window of a phone: its name may take more lines than one. */
export const isPhone = ({ place, width }: TileSpec): boolean => place !== undefined && width < 400;

/** What a place's label needs beside the next: the longest word of a phone's name and of a finding, for no word is broken. */
export function placeLabelWidth(title: string, width: number, finding: string | null): number {
  return Math.ceil(Math.max(width < 400 ? longestWord(title) : 0, finding === null ? 0 : FINDING_SIGN + longestWord(finding))) + LABEL_GAP;
}

/** The height of the labels above a row, in screen pixels. A phone's name that needs a third line gets the room for it. */
function labelHeight(row: readonly TileSpec[], perPixel: number): number {
  return Math.max(METRICS.tileHeader, ...row.filter(isPhone).map(({ place, width }) => {
    const shown = width / perPixel;
    // As in Tile.svelte: a narrow window has no sign, and the buttons lie over the name.
    const beside = (place!.icon && shown > 96 ? NAME_SIGN : 0) + (shown > 260 ? NAME_BUTTONS : 0);
    return Math.ceil(linesOf(place!.title, shown - beside) * NAME_LINE);
  }));
}

function tileAdvance(spec: TileSpec, perPixel: number): number {
  const notes = isSmallAsset(spec.width) ? (spec.asset?.marks ?? []).map(noteWidth) : [];
  return Math.max(spec.width + METRICS.tileGap, Math.max(spec.labelWidth ?? 0, ...notes) * perPixel);
}

/** The room under a tile for its finding, no less than three lines, or for the notes about its marks. */
function roomUnder({ place, asset, width }: TileSpec, perPixel: number): number {
  const labels = new Map(asset?.marks?.map((mark) => [mark.label, noteWidth(mark)]));
  const lines = place?.finding ? Math.max(3, linesOf(place.finding, width / perPixel - FINDING_SIGN)) : [...labels.values()].reduce((sum, wide) => sum + (isSmallAsset(width) ? 1 : Math.ceil((wide * perPixel) / width)), 0);
  return lines === 0 ? 0 : (lines * NOTE_LINE + 20) * perPixel;
}

/** Keep the board within the scene width even when the unscaled labels need extra room. */
export function boardRows(tiles: readonly TileSpec[], width: number, perPixel = 0): TileSpec[][] {
  const rows: TileSpec[][] = [];
  let nextX = 0;
  for (const tile of tiles) {
    const row = rows.at(-1);
    if (row && nextX + tile.width <= width) {
      row.push(tile);
      nextX += tileAdvance(tile, perPixel);
    } else {
      rows.push([tile]);
      nextX = tileAdvance(tile, perPixel);
    }
  }
  return rows;
}

/**
 * Places the plan top to bottom. `heights` holds each tile's reported document height. `zoom` is the zoom the canvas
 * is drawn at: the title and header rows are sized so that they are their `METRICS` in screen pixels at that zoom.
 */
export function placeCanvas(groups: readonly GroupPlan[], heights: Readonly<Record<string, number | undefined>>, zoom = 1, compact = false): CanvasLayout {
  const perPixel = 1 / (Number.isFinite(zoom) && zoom > 0 ? zoom : 1);
  const groupTitle = METRICS.groupTitle * perPixel;
  const frameHeader = METRICS.frameHeader * perPixel;
  const groupGap = Math.max(METRICS.groupGap, MIN_GROUP_GAP_PX * perPixel);
  const layout: CanvasLayout = { groups: [], frames: [], tiles: [], bounds: { x: 0, y: 0, width: 0, height: 0 } };
  let y = 0;
  let maxRight = 0;
  for (const group of groups) {
    const groupTop = y;
    let groupRight = 0;
    const notices = group.brand?.notices.length ?? 0;
    const titleHeight = groupTitle + notices * (compact ? 40 : 20) * perPixel;
    y += titleHeight;
    group.frames.forEach((plan, index) => {
      if (index > 0) y += METRICS.frameGap;
      const frameTop = y;
      let frameRight = 0;
      y += frameHeader;
      const board = plan.board ? plan.rows.flat() : null;
      const rows = board ? boardRows(board, Math.max(groupRight, ...board.map(({ width }) => width)), perPixel) : plan.rows;
      rows.forEach((row, rowIndex) => {
        if (rowIndex > 0) y += METRICS.rowGap;
        let x = 0;
        let rowHeight = 0;
        const tileHeader = labelHeight(row, perPixel) * perPixel;
        for (const spec of row) {
          const pageHeight = spec.place?.height ?? spec.asset?.height ?? clampTileHeight(heights[spec.id]);
          layout.tiles.push({ spec, x, y, width: spec.width, height: tileHeader + pageHeight, headerHeight: tileHeader, pageHeight });
          rowHeight = Math.max(rowHeight, tileHeader + pageHeight + roomUnder(spec, perPixel));
          frameRight = Math.max(frameRight, x + spec.width);
          x += tileAdvance(spec, perPixel);
        }
        y += rowHeight;
      });
      layout.frames.push({ plan, x: 0, y: frameTop, width: Math.max(frameRight, 0), height: y - frameTop, headerHeight: frameHeader });
      groupRight = Math.max(groupRight, frameRight);
    });
    layout.groups.push({ id: group.id, title: group.title, x: 0, y: groupTop, width: groupRight, height: y - groupTop, titleHeight,
      lineY: groupTop === 0 ? null : groupTop - groupGap * (1 - GROUP_LINE_POSITION),
      ...(group.brand ? { brand: group.brand } : {}),
    });
    maxRight = Math.max(maxRight, groupRight);
    y += groupGap;
  }
  layout.bounds = { x: 0, y: 0, width: maxRight, height: Math.max(0, y - groupGap) };
  return layout;
}

/** A route tile for a path typed by the owner, with an id no existing route uses. Null when the path is not usable. */
export function routeTileForPath(input: string, existing: readonly RouteTile[]): RouteTile | null {
  const path = input.trim();
  if (!path.startsWith("/") || path.startsWith("//") || path.length > 1024 || /[\s\\]/.test(path)) return null;
  const slug = path.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "home";
  const taken = new Set(existing.map(({ id }) => id));
  let id = `route-${slug}`;
  for (let n = 2; taken.has(id); n += 1) id = `route-${slug}-${n}`;
  return { id, title: path.slice(0, 80), urlPath: path };
}

/** The layout file to save when nothing has been saved yet. */
export function emptyLayout(): LayoutFile {
  return { schemaVersion: DESIGNPLANE_SCHEMA_VERSION, widths: [...DEFAULT_WIDTHS], screens: [], routes: [], tiles: {} };
}

export function withRoute(layout: LayoutFile, route: RouteTile): LayoutFile {
  return { ...layout, routes: [...layout.routes, route] };
}

export function withHidden(layout: LayoutFile, sourceId: string, hidden: boolean): LayoutFile {
  const widths = layout.tiles[sourceId]?.widths;
  const rest = widths ? { widths } : {};
  const tiles = { ...layout.tiles };
  if (hidden) tiles[sourceId] = { ...rest, hidden: true };
  else if (Object.keys(rest).length > 0) tiles[sourceId] = rest;
  else delete tiles[sourceId];
  return { ...layout, tiles };
}

/**
 * Moves a frame one place up (`-1`) or down (`1`) among the frames its screen shows, which is also the order of the
 * screen's whole page. It passes hidden frames, so one press always changes what is seen. The layout is returned
 * as it was when the frame is unknown or already first or last.
 */
export function withFrameMoved(layout: LayoutFile, frames: readonly Frame[], frameId: string, by: -1 | 1): LayoutFile {
  const frame = frames.find(({ id }) => id === frameId);
  if (!frame) return layout;
  const ids = (orderedScreens(frames, layout).get(frame.screen)?.frames ?? []).map(({ id }) => id);
  const from = ids.indexOf(frameId);
  let to = from + by;
  while (to >= 0 && to < ids.length && isHidden(layout, ids[to] as string)) to += by;
  if (from < 0 || to < 0 || to >= ids.length) return layout;
  ids.splice(from, 1);
  ids.splice(to, 0, frameId);
  return withFrameOrder(layout, frame.screen, ids);
}

/** Places a frame before another in its screen, or after the last frame. */
export function withFramePlaced(layout: LayoutFile, frames: readonly Frame[], frameId: string, beforeId: string | null): LayoutFile {
  const frame = frames.find(({ id }) => id === frameId);
  if (!frame || beforeId === frameId) return layout;
  const order = (orderedScreens(frames, layout).get(frame.screen)?.frames ?? []).map(({ id }) => id);
  const ids = order.filter((id) => id !== frameId);
  const at = beforeId === null ? ids.length : ids.indexOf(beforeId);
  if (at < 0) return layout;
  ids.splice(at, 0, frameId);
  return ids.every((id, index) => id === order[index]) ? layout : withFrameOrder(layout, frame.screen, ids);
}

function withFrameOrder(layout: LayoutFile, name: string, ids: string[]): LayoutFile {
  const listed = layout.screens.some((screen) => screen.name === name);
  const screens = listed
    ? layout.screens.map((screen) => (screen.name === name ? { ...screen, frames: ids } : screen))
    : [...layout.screens, { name, frames: ids }];
  return { ...layout, screens };
}

/** The app path the layout gives a screen, or null. */
export function screenPathOf(layout: LayoutFile | null, screen: string): string | null {
  return layout?.screens.find(({ name }) => name === screen)?.path ?? null;
}

/**
 * What the owner typed as a screen's path, ready to store: `{ path: null }` for an empty field, which takes the path
 * away, or `{ problem }` with what to tell the owner when it cannot be a path or another screen has it.
 */
export function readScreenPath(input: string, layout: LayoutFile | null, screen: string): { path: string | null } | { problem: string } {
  const typed = input.trim();
  if (typed === "") return { path: null };
  if (!typed.startsWith("/")) return { problem: "A path starts with /, for example /pricing." };
  if (typed.length > SCREEN_PATH_MAX_LENGTH) return { problem: "This path is too long." };
  if (!screenPathSchema.safeParse(typed).success) return { problem: "A path has no query, # part or space: /pricing, not /pricing?plan=pro." };
  const path = normaliseScreenPath(typed);
  const other = layout?.screens.find(({ name, path: taken }) => name !== screen && taken !== undefined && normaliseScreenPath(taken) === path);
  return other ? { problem: `The ${other.name} screen already has ${path}.` } : { path };
}

/** Gives a screen a path, or takes it away with `null`. A screen the layout does not list yet is added with its frames. */
export function withScreenPath(layout: LayoutFile, frames: readonly Frame[], screen: string, path: string | null): LayoutFile {
  const change = (entry: LayoutFile["screens"][number]): LayoutFile["screens"][number] => {
    const next = { ...entry };
    if (path === null) delete next.path;
    else next.path = path;
    return next;
  };
  if (layout.screens.some(({ name }) => name === screen)) {
    return { ...layout, screens: layout.screens.map((each) => (each.name === screen ? change(each) : each)) };
  }
  const ids = (orderedScreens(frames, layout).get(screen)?.frames ?? []).map(({ id }) => id);
  return { ...layout, screens: [...layout.screens, change({ name: screen, frames: ids })] };
}

/**
 * The tile that stands for a screen when a link leads to it: its whole page, else its first frame, at `width` when
 * the row has that width and at its widest otherwise. Null for a screen with nothing on the canvas.
 */
export function screenTile(groups: readonly GroupPlan[], screen: string, width: number): TileSpec | null {
  const plans = groups.find(({ id }) => id === screen)?.frames ?? [];
  const row = (plans.find((plan) => plan.screen !== null) ?? plans[0])?.rows[0] ?? [];
  return row.find((spec) => spec.width === width) ?? row.at(-1) ?? null;
}

/** Turns one width on or off for the whole canvas; the last width stays. */
export function withWidthToggled(layout: LayoutFile, width: number): LayoutFile {
  const has = layout.widths.includes(width);
  const widths = has ? layout.widths.filter((value) => value !== width) : uniqueSorted([...layout.widths, width]);
  return widths.length === 0 || widths.length > 6 ? layout : { ...layout, widths };
}
