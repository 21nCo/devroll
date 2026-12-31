import { normaliseScreenPath, screenTileId, type CheckResult, type LayoutFile, type ScreenLinkMessage } from "@designplane/core";
import type { MessageContext, Recipient, Thread, ThreadKind } from "@devroll/iteration";
import type { IterationClient } from "@devroll/iteration/client";
import { untrack } from "svelte";
import { activeVariantsOf, anchorFrameId, anchorTileId, buildChoiceContext, buildMessageContext, buildSelection, buildTileContext, choiceMessage, type PickedMessage } from "../canvas/comment";
import {
  isHidden, screenPathOf, placeCanvas, planCanvas, readScreenPath, routeTileForPath, screenTile, withFrameMoved, withFramePlaced, withHidden, withRoute, withScreenPath,
  withVariantSwitches, withWidthToggled,
  type CanvasLayout, type FramePlan, type GroupPlan, type TileBox, type TileSpec,
} from "../canvas/layout";
import { chatPlaceOf, fullPageTiles, pageBlock, placeFullPages, readPageViews, screenOfLive, threadPlace, withPages, type FullVisit, type PageView } from "../canvas/pages";
import { placePins, type Pin } from "../canvas/pins";
import { centreDistance, nextLiveTiles, rectsIntersect, screenToCanvas, stepZoom, visibleRect, type Point, type Rect, type View } from "../canvas/view";
import { pngBlob, type DesignplaneApi } from "../lib/api";
import type { EventStream, EventStreamStatus } from "../lib/events";
import type { UpdateCheck } from "../lib/update";
import { CanvasState } from "./canvas.svelte";
import { ProjectState } from "./project.svelte";
import { ThreadsState } from "./threads.svelte";
import { TilesState } from "./tiles.svelte";

export const PANEL_WIDTH_KEY = "panelWidth";
export type PickTool = "comment" | "select";
export const PANEL_MIN_WIDTH = 320;
export const PANEL_MAX_WIDTH = 640;
export const PANEL_DEFAULT_WIDTH = 380;
const NOTICE_MS = 4000;
/** How long the tile a link led to stays marked. */
const FLASH_MS = 1600;
/** How long the canvas keeps that tile in view while the tiles around it load and take their heights. */
const HOLD_MS = 5000;
const FIT_ROUNDS = 16;
/** The room `fitRect` leaves around what it fits, in screen pixels. */
const FIT_PADDING = 48;

export interface Notice { text: string; tone: "info" | "danger" }
export interface PendingChoice { spec: TileSpec; frameName: string; slot: string; variant: string; /** The options the owner chose from. */ options: string[] }
interface CommentDraft {
  context: MessageContext;
  screenshot: Promise<Blob | null>;
}

interface FullEntry {
  visit: FullVisit;
  scroll: Map<string, Point>;
}

export interface HiddenSource { id: string; name: string }

export interface WorkspaceDeps {
  api: DesignplaneApi;
  events: EventStream;
  client: IterationClient;
  now?: () => Date;
  /** Puts a PNG on the clipboard. */
  copyImage?: (png: Blob) => Promise<void>;
  /** Where the panel width and the page views are kept: `viewStorage`. Left out, they last for this visit. */
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  /** Finds out whether the daemon serves a newer canvas app than this tab runs. Left out, nothing is checked. */
  update?: UpdateCheck;
}

export function clampPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return PANEL_DEFAULT_WIDTH;
  return Math.round(Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, width)));
}

async function copyImageToClipboard(png: Blob): Promise<void> {
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** Everything the canvas app knows and can do. Components read it and call its methods; none of them fetch. */
export class Workspace {
  readonly project: ProjectState;
  readonly canvas = new CanvasState();
  readonly tiles = new TilesState();
  readonly threads: ThreadsState;
  readonly client: IterationClient;

  /* Canvas modes. */
  picking = $state<PickTool | null>(null);
  get commentMode(): boolean { return this.picking !== null; }
  /** The tile whose page takes pointer input; every other tile lets the canvas pan and zoom. */
  activeTileId = $state<string | null>(null);
  /** Space is held in a tile's page, which has the keyboard: a drag pans, wherever it starts. */
  spaceInPage = $state(false);
  fullView = $state(false);
  fullPanelOpen = $state(false);
  #fullEntries = $state.raw<readonly FullEntry[]>([]);
  #fullIndex = $state(-1);
  #canvasSelection: string | null = null;
  fullEpoch = $state(0);
  fullScroll = $state.raw<Readonly<Record<string, Point>>>({});
  readonly fullVisit: FullVisit | null = $derived(this.#fullEntries[this.#fullIndex]?.visit ?? null);
  comparing = $state<string | null>(null);
  turnPictures = $state.raw<ReadonlyMap<string, { tileId: string; image: Blob }>>(new Map());
  #observedTurns: ReadonlySet<string> | null = null;
  pageViews = $state.raw<Readonly<Record<string, PageView>>>({});
  selectedTileId = $state<string | null>(null);
  /** A frame or route shown alone with all of its tiles. */
  focusId = $state<string | null>(null);
  /** The variant of each slot the owner last selected a tile of. A screen's whole page shows these. */
  variantChoice = $state.raw<Readonly<Record<string, string>>>({});
  /** The tile a link in another tile's page led to, marked for a moment so the eye finds it. */
  flashTileId = $state<string | null>(null);
  /** The tile a link led to, while the canvas still follows it: tiles that load above it move it. */
  heldTileId = $state<string | null>(null);
  hoveredThreadId = $state<string | null>(null);
  liveTileIds = $state.raw<ReadonlySet<string>>(new Set());

  /* Right panel. */
  panelOpen = $state(true);
  panelWidth = $state(PANEL_DEFAULT_WIDTH);
  panelTab = $state<"threads" | "chat">("threads");
  chatPlace = $state<string | null>(null);
  #chatView = $state.raw<View | null>(null);
  readonly #chatDrafts = new Map<string | null, Map<string, string>>();
  threadId = $state<string | null>(null);
  threadKind = $state<ThreadKind>("chat");
  commentDraft = $state.raw<CommentDraft | null>(null);
  commentText = $state("");
  commentSending = $state(false);
  commentError = $state<string | null>(null);
  #commentThread: { id: string; runAgent: boolean } | null = null;
  pendingContext = $state.raw<MessageContext | null>(null);
  pendingScreenshot = $state.raw<Blob | null>(null);

  /* Dialogs. */
  agentsOpen = $state(false);
  shortcutsOpen = $state(false);
  addRouteOpen = $state(false);
  pendingChoice = $state.raw<PendingChoice | null>(null);

  socket = $state<EventStreamStatus>("closed");
  /** The daemon serves a newer canvas app and the tab could not reload by itself. */
  updateReady = $state(false);
  notice = $state.raw<Notice | null>(null);

  readonly #basePlan: GroupPlan[] = $derived.by(() => withVariantSwitches(planCanvas({
    frames: this.project.frames, layout: this.project.layout, slots: this.tiles.frameSlots, choice: this.variantChoice,
  }), this.variantChoice));
  readonly pages: GroupPlan[] = $derived.by(() => withPages(this.#basePlan, this.project.layout, this.pageViews));
  readonly chatPage = $derived(this.#basePlan.find(({ id }) => screenTileId(id) === this.chatPlace));
  readonly chatFrame = $derived.by(() => this.project.frames.find(({ id }) => id === this.chatPlace));
  readonly #chatScreenFrames = $derived.by(() => {
    const page = this.chatPage;
    if (!page) return [];
    return this.project.frames.filter(({ id, screen }) => {
      const group = this.project.layout?.screens.find(({ frames }) => frames.includes(id));
      return (group?.name ?? screen) === page.id;
    });
  });
  readonly earlierThreads = $derived.by(() => this.threads.threads.flatMap((thread) => {
    if (thread.status === "archived") return [];
    const place = threadPlace(thread);
    const frame = place === this.chatPlace ? null : this.#chatScreenFrames.find(({ id }) => id === place);
    if (place !== this.chatPlace && !frame) return [];
    const holder = this.threads.holder(thread);
    const stage = thread.status === "done" ? 3
      : thread.status === "needs-info" || this.threads.turns.get(thread.id)?.status === "awaiting-approval" ? 0
      : holder?.busy || thread.status === "working" ? 1
      : thread.messages.at(-1)?.author.kind === "agent" ? 0 : 2;
    return [{ thread, frame: frame?.name, stage, holder }];
  }).sort((a, b) => a.stage - b.stage || b.thread.updatedAt.localeCompare(a.thread.updatedAt)));
  readonly chatAnchor = $derived.by(() => {
    const place = this.chatPlace;
    if (place === null) return null;
    const selected = this.tile(this.selectedTileId)?.spec;
    const matches = (spec: TileSpec) => chatPlaceOf(spec.sourceId) === place;
    const spec = selected && matches(selected) ? selected : this.layout.tiles.map(({ spec }) => spec).find(matches)
      ?? this.#basePlan.flatMap(({ frames }) => frames.flatMap(({ rows }) => rows.flat())).find(matches);
    if (spec) return buildTileContext(spec, activeVariantsOf(spec, this.tiles.runtime(spec.id).slots));
    // A single-frame page has no composite tile, and an existing draft may outlast a visible tile.
    return { pageUrl: null, target: null, activeVariants: {}, viewportWidth: null,
      surface: { tileId: `${place}@page`, frameId: this.chatFrame?.id ?? null, filePath: this.chatFrame?.filePath ?? null } };
  });
  readonly plan: GroupPlan[] = $derived.by(() => {
    if (this.focusId === null) return this.pages;
    return withVariantSwitches(planCanvas({
      frames: this.project.frames, layout: this.project.layout, slots: this.tiles.frameSlots, focus: this.focusId, choice: this.variantChoice,
    }), this.variantChoice);
  });
  readonly comparedFrame = $derived(this.comparing === null ? null
    : this.plan.flatMap(({ frames }) => frames).find(({ sourceId, variantSlot }) => sourceId === this.comparing && variantSlot !== null) ?? null);
  /** A number, so panning (same zoom, new view object) does not lay the canvas out again. */
  readonly #zoom: number = $derived(this.canvas.view.zoom);
  readonly layout: CanvasLayout = $derived.by(() => {
    if (this.fullVisit === null) return placeCanvas(this.plan, this.tiles.heights, this.#zoom);
    const { width, height } = this.canvas.viewport;
    return placeFullPages(fullPageTiles(this.fullVisit, this.#basePlan, width), height);
  });
  /** The last chosen place stays marked until the camera moves away from it. */
  readonly outlinePlace = $derived.by(() => {
    const place = this.chatPlace;
    if (place === null || this.canvas.view === this.#chatView) return place;
    const box = this.layout.frames.find(({ plan }) => plan.sourceId === place)
      ?? this.layout.groups.find(({ id }) => screenTileId(id) === place);
    return box && rectsIntersect(box, visibleRect(this.canvas.view, this.canvas.viewport)) ? place : null;
  });
  readonly pins: Map<string, Pin[]> = $derived.by(() => {
    const pageHeights: Record<string, number> = {};
    if (this.fullVisit === null) for (const tile of this.layout.tiles) pageHeights[tile.spec.id] = tile.pageHeight;
    return placePins(this.threads.threads, this.layout.tiles.map(({ spec }) => spec), pageHeights);
  });
  readonly hidden: HiddenSource[] = $derived.by(() => {
    const layout = this.project.layout;
    const frames = this.project.frames.filter(({ id }) => isHidden(layout, id)).map(({ id }) => ({ id, name: id }));
    const screens = (layout?.screens ?? []).map(({ name }) => ({ id: screenTileId(name), name: `${name} (whole screen)` })).filter(({ id }) => isHidden(layout, id));
    const routes = (layout?.routes ?? []).filter(({ id }) => isHidden(layout, id)).map(({ id, title, urlPath }) => ({ id, name: title || urlPath }));
    return [...screens, ...frames, ...routes];
  });
  /** The pinned thread to draw as highlighted: the hovered one, else the open one. */
  readonly highlightedThreadId: string | null = $derived(this.hoveredThreadId ?? (this.panelOpen && this.panelTab === "chat" ? this.threadId : null));

  readonly #api: DesignplaneApi;
  readonly #events: EventStream;
  readonly #update: UpdateCheck | null;
  #listedThread: string | null = null;
  readonly #now: () => Date;
  readonly #copyImage: (png: Blob) => Promise<void>;
  readonly #storage: Pick<Storage, "getItem" | "setItem"> | null;
  readonly #seen = new Map<string, number>();
  #noticeTimer: ReturnType<typeof setTimeout> | null = null;
  #flashTimer: ReturnType<typeof setTimeout> | null = null;
  #holdTimer: ReturnType<typeof setTimeout> | null = null;
  #fitted = false;
  #viewsKey: string | null = null;
  #layoutSaved = Promise.resolve(true);
  #loading = Promise.resolve();

  constructor(deps: WorkspaceDeps) {
    this.#api = deps.api;
    this.#events = deps.events;
    this.client = deps.client;
    this.#update = deps.update ?? null;
    this.#now = deps.now ?? (() => new Date());
    this.#copyImage = deps.copyImage ?? copyImageToClipboard;
    this.#storage = deps.storage ?? null;
    this.project = new ProjectState(deps.api);
    this.threads = new ThreadsState(deps.client);
    try {
      const stored = this.#storage?.getItem(PANEL_WIDTH_KEY);
      if (stored) this.panelWidth = clampPanelWidth(Number(stored));
    } catch { /* Storage is blocked: the default width is used. */ }
  }

  /** Connects to the daemon and loads the first state. Returns the function that disconnects. */
  start(): () => void {
    let opened = false;
    const stops = [
      this.threads.follow(),
      this.#events.subscribe((event) => void this.project.receive(event)),
      this.#events.onStatus((status) => {
        this.socket = status;
        // What changed before the events first opened is in no event; after a drop `onReconnect` says so.
        if (status !== "open" || opened) return;
        opened = true;
        void this.reload();
      }),
      this.#events.onReconnect(() => void this.reload()),
      this.#events.onReconnect(() => void this.checkForUpdate()),
    ];
    this.#events.start();
    const leaving = (event: Event) => { if (this.hasUnsentText) event.preventDefault(); };
    window.addEventListener("beforeunload", leaving);
    void this.reload();
    return () => {
      window.removeEventListener("beforeunload", leaving);
      for (const stop of stops) stop();
      this.#events.close();
      this.canvas.dispose();
      if (this.#noticeTimer !== null) clearTimeout(this.#noticeTimer);
      if (this.#flashTimer !== null) clearTimeout(this.#flashTimer);
      if (this.#holdTimer !== null) clearTimeout(this.#holdTimer);
    };
  }

  async reload(): Promise<void> {
    this.#loading = this.project.load();
    await Promise.all([
      this.#loading,
      this.client.refresh().catch(() => undefined),
      // An older daemon does not say who listens.
      Promise.resolve().then(() => this.client.listOutsideAgents()).catch(() => undefined),
    ]);
    const root = this.project.info?.root;
    const key = root ? "pageViews" : null;
    if (key === this.#viewsKey) return;
    this.#viewsKey = key;
    try {
      this.pageViews = key === null ? {} : readPageViews(this.#storage?.getItem(key) ?? "{}");
    } catch {
      this.pageViews = {};
    }
  }

  /** Whether a reload would lose something: an open comment, a picked element, or a text written at any place. */
  get hasUnsent(): boolean {
    return this.hasUnsentText || this.commentSending || this.pendingContext !== null;
  }

  /** Whether a comment or a chat message, at any place, is written and not sent. */
  get hasUnsentText(): boolean {
    return this.commentText.trim() !== ""
      || [...this.#chatDrafts.values()].some((drafts) => [...drafts.values()].some((text) => text.trim() !== ""));
  }

  /** A daemon that restarted may serve a newer canvas app: the tab reloads, or offers to when something is unsent. */
  async checkForUpdate(): Promise<void> {
    if (this.#update && this.socket === "open" && await this.#update.check(() => this.hasUnsent)) this.updateReady = true;
  }

  reloadForUpdate(): void {
    this.#update?.reload();
  }

  say(text: string, tone: Notice["tone"] = "info"): void {
    this.notice = { text, tone };
    if (this.#noticeTimer !== null) clearTimeout(this.#noticeTimer);
    this.#noticeTimer = setTimeout(() => {
      this.#noticeTimer = null;
      this.notice = null;
    }, NOTICE_MS);
  }

  /* ---- Canvas ---- */

  tile(tileId: string | null): TileBox | null {
    return tileId === null ? null : this.layout.tiles.find(({ spec }) => spec.id === tileId) ?? null;
  }

  /** Decides which tiles keep a loaded iframe for the current camera. Call when the camera or the layout changes. */
  refreshLiveTiles(now: number = Date.now()): void {
    if (this.fullVisit !== null) return;
    const { view, viewport } = this.canvas;
    if (viewport.width === 0 || viewport.height === 0) return;
    const tiles = this.layout.tiles.map((tile) => ({ id: tile.spec.id, rect: tile as Rect }));
    const next = nextLiveTiles(tiles, view, viewport, this.#seen, now);
    this.#seen.clear();
    for (const [id, seen] of next) this.#seen.set(id, seen);
    const current = untrack(() => this.liveTileIds);
    if (current.size !== next.size || [...next.keys()].some((id) => !current.has(id))) this.liveTileIds = new Set(next.keys());
  }

  /**
   * The label rows keep their size on screen, so the layout depends on the zoom and a fit changes what it fits.
   * Repeating the fit settles it: each round's zoom is closer to the one whose layout it fits.
   */
  #settle(fit: () => void): void {
    for (let round = 0; round < FIT_ROUNDS; round += 1) {
      const before = this.canvas.view.zoom;
      fit();
      if (Math.abs(this.canvas.view.zoom - before) < 0.00001) break;
    }
  }

  /**
   * Zooms about a screen point. The tile under the point (or the nearest one above or below it) keeps its place on
   * screen, although the label rows above it take a different share of the canvas at the new zoom.
   */
  zoomAt(anchor: Point, zoom: number): void {
    if (this.fullVisit !== null) return;
    const point = screenToCanvas(this.canvas.view, anchor);
    const verticalGap = (tile: TileBox) => Math.max(tile.y - point.y, point.y - (tile.y + tile.height), 0);
    const horizontalGap = (tile: TileBox) => Math.max(tile.x - point.x, point.x - (tile.x + tile.width), 0);
    const held = [...this.layout.tiles].sort((a, b) => verticalGap(a) - verticalGap(b) || horizontalGap(a) - horizontalGap(b))[0];
    this.canvas.zoomAt(anchor, zoom);
    const moved = held ? this.tile(held.spec.id) : null;
    if (!held || !moved) return;
    const shift = (moved.y + moved.headerHeight) - (held.y + held.headerHeight);
    if (shift !== 0) this.canvas.pan(0, -shift * this.canvas.view.zoom);
  }

  zoomStep(direction: 1 | -1): void {
    this.zoomAt(this.canvas.centre, stepZoom(this.canvas.view.zoom, direction));
  }

  actualSize(): void {
    this.zoomAt(this.canvas.centre, 1);
  }

  fitAll(): void {
    if (this.fullVisit !== null) return;
    this.#settle(() => this.canvas.fit(this.layout.bounds));
    // The label rows keep their size, so many frames cannot all fit at any zoom. They are then shown from the top
    // at the zoom that fits their width, instead of as specks that still run off the screen.
    const { bounds } = this.layout;
    if (bounds.height * this.canvas.view.zoom > this.canvas.viewport.height - FIT_PADDING * 2 + 1) this.#settle(() => this.canvas.show(this.layout.bounds));
  }

  /** Fits everything once, the first time there is both a viewport and something to show. */
  fitOnce(): void {
    if (this.fullVisit !== null || this.#fitted || this.canvas.viewport.width === 0 || this.layout.tiles.length === 0) return;
    this.#fitted = true;
    this.#settle(() => this.canvas.show(this.layout.bounds));
  }

  /** Zooms to the selected tile, or to the tile nearest the middle of the viewport. */
  zoomToTile(): void {
    if (this.fullVisit !== null) return;
    const visible = visibleRect(this.canvas.view, this.canvas.viewport);
    const target = this.tile(this.selectedTileId)
      ?? [...this.layout.tiles].sort((a, b) => centreDistance(a, visible) - centreDistance(b, visible))[0];
    if (!target) return;
    this.#showTile(target.spec.id);
  }

  selectTile(tileId: string | null): void {
    this.selectedTileId = tileId;
    this.#chooseVariants(tileId);
  }

  showVariant(slot: string, variant: string): void {
    this.releaseTile();
    this.variantChoice = { ...this.variantChoice, [slot]: variant };
    if (this.tile(this.selectedTileId) === null) this.selectedTileId = null;
    if (this.fullVisit?.sourceId && this.project.frames.some(({ id }) => id === this.fullVisit?.sourceId)) {
      const current = this.#fullEntries[this.#fullIndex];
      const design = this.#basePlan.flatMap(({ frames }) => frames).find(({ sourceId }) => sourceId === current?.visit.sourceId)?.rows[0]?.[0];
      if (current && design) {
        this.#fullEntries = this.#fullEntries.map((entry) => entry === current ? { visit: { ...entry.visit, tileId: design.id }, scroll: new Map() } : entry);
        this.fullScroll = {};
      }
    }
  }

  /** Selecting a frame's tile on a variant row (or its default row) is the owner's choice for that frame's slots. */
  #chooseVariants(tileId: string | null): void {
    const spec = untrack(() => this.tile(tileId)?.spec);
    if (!spec || spec.kind !== "frame" || spec.variantLabel === null) return;
    const current = untrack(() => this.variantChoice);
    if (Object.entries(spec.variants).some(([slot, variant]) => current[slot] !== variant)) this.variantChoice = { ...current, ...spec.variants };
  }

  /**
   * A link in a tile's page names another screen's path. The tile keeps the page its label names; the canvas moves
   * to the other screen's whole page (its only frame, for a screen of one), at the same width when it has it, marks
   * it, and lets it take the next click, so a walk through the pages goes on from there.
   */
  followLink(from: TileSpec, link: ScreenLinkMessage): void {
    if (this.fullVisit !== null) {
      this.followPath(from, link.path);
      return;
    }
    if (this.focusId !== null) this.focusId = null;
    const target = screenTile(this.plan, link.screen, from.width);
    if (!target) {
      this.say(`${link.path} is the ${link.screen} screen, which is hidden on the canvas.`);
      return;
    }
    this.#leadTo(target);
    this.say(`${link.path} is the ${link.screen} screen: showing it.`);
  }

  /** Follows a link to the tile for its path, or opens it in the full-width preview. */
  followPath(from: TileSpec, path: string, routed = false): void {
    const pathname = (at: string) => normaliseScreenPath(at.split(/[?#]/, 1)[0] || "/");
    const wanted = pathname(path);
    const screen = this.#basePlan.find(({ id }) => {
      const own = screenPathOf(this.project.layout, id);
      return own !== null && normaliseScreenPath(own) === wanted;
    });
    const block = screen && pageBlock(screen);
    const routes = this.#basePlan.flatMap(({ frames }) => frames).filter(({ route }) => route !== null);
    const route = routes.find(({ route }) => route?.urlPath === path)
      ?? (/[?#]/.test(path) ? undefined : routes.find(({ route }) => route && !/[?#]/.test(route.urlPath) && pathname(route.urlPath) === wanted));
    if (this.fullVisit === null && !routed) {
      if (screen) {
        this.followLink(from, { type: "navigate", screen: screen.id, path });
        return;
      }
      const row = route?.rows[0] ?? [];
      const target = row.find(({ width }) => width === from.width) ?? row.at(-1);
      if (target) {
        if (target.id !== from.id) {
          this.focusId = null;
          this.#leadTo(target);
        }
        return;
      }
    }
    if (this.fullVisit === null) this.openFullWidth(from);
    const view = this.fullVisit?.view;
    const show: PageView = block && view === "both" ? "both"
      : block && from.kind !== "route" && !routed ? "design" : "live";
    this.#openFull({
      sourceId: block?.sourceId ?? route?.sourceId ?? null, tileId: null,
      path, title: screen?.title ?? route?.route?.title ?? path, view: show,
    });
  }

  openFullWidth(spec?: TileSpec): void {
    if (this.fullVisit !== null) return;
    const visible = visibleRect(this.canvas.view, this.canvas.viewport);
    const tile = spec ?? this.tile(this.selectedTileId)?.spec
      ?? [...this.layout.tiles].sort((a, b) => centreDistance(a, visible) - centreDistance(b, visible))[0]?.spec;
    if (!tile) return;
    const liveScreen = screenOfLive(tile.sourceId);
    const group = this.#basePlan.find(({ id, frames }) => id === liveScreen || frames.some(({ sourceId }) => sourceId === tile.sourceId));
    const block = group && pageBlock(group);
    const whole = block && (liveScreen !== null || block.sourceId === tile.sourceId);
    const path = tile.kind === "route" ? tile.urlPath : whole && group ? screenPathOf(this.project.layout, group.id) : null;
    const view = whole && group && path !== null && block.route === null ? this.pageViews[group.id] ?? "design" : tile.kind === "route" ? "live" : "design";
    this.#canvasSelection = this.selectedTileId;
    this.#openFull({ sourceId: whole ? block.sourceId : tile.sourceId, tileId: tile.id, title: whole && group && block.route === null ? group.title : tile.name, view, path });
  }

  #openFull(visit: FullVisit): void {
    const current = this.fullVisit;
    if (current?.sourceId === visit.sourceId && current.path === visit.path && current.view === visit.view) return;
    this.#fullEntries = [...this.#fullEntries.slice(0, this.#fullIndex + 1), { visit, scroll: new Map() }];
    this.#fullIndex += 1;
    this.#enterFullEntry();
  }

  fullNeighbor(by: -1 | 1): FullVisit | null {
    return this.#fullEntries[this.#fullIndex + by]?.visit ?? null;
  }

  goFull(by: -1 | 1): void {
    if (this.fullNeighbor(by) === null) return;
    this.#fullIndex += by;
    this.#enterFullEntry();
  }

  #enterFullEntry(): void {
    this.fullEpoch += 1;
    this.fullScroll = Object.fromEntries(this.#fullEntries[this.#fullIndex]?.scroll ?? []);
    this.spaceInPage = false;
    this.heldTileId = null;
    this.flashTileId = null;
    const first = this.layout.tiles[0]?.spec.id ?? null;
    this.selectedTileId = first;
    this.activeTileId = first;
    if (first !== null) this.#chatAtTile(first);
  }

  closeFullWidth(): void {
    if (this.fullVisit === null) return;
    this.#fullEntries = [];
    this.#fullIndex = -1;
    this.fullScroll = {};
    this.releaseTile();
    this.selectedTileId = this.tile(this.#canvasSelection)?.spec.id ?? null;
    this.#canvasSelection = null;
  }

  recordFullScroll(id: string, point: Point): void {
    const entry = this.#fullEntries[this.#fullIndex];
    if (!entry || this.tile(id) === null) return;
    entry.scroll.set(id, point);
    this.fullScroll = { ...this.fullScroll, [id]: point };
  }

  fullScreen(visit: FullVisit): string | null {
    const group = this.#basePlan.find((group) => {
      const block = pageBlock(group);
      return block && block.route === null && visit.sourceId === block.sourceId;
    });
    return group && screenPathOf(this.project.layout, group.id) !== null ? group.id : null;
  }

  /** Shows a tile a link led to, marks it, and lets it take the next click. */
  #leadTo(target: TileSpec): void {
    this.activateTile(target.id);
    this.#showTile(target.id);
    this.heldTileId = target.id;
    this.flashTileId = target.id;
    if (this.#flashTimer !== null) clearTimeout(this.#flashTimer);
    this.#flashTimer = setTimeout(() => {
      this.#flashTimer = null;
      this.flashTileId = null;
    }, FLASH_MS);
    if (this.#holdTimer !== null) clearTimeout(this.#holdTimer);
    this.#holdTimer = setTimeout(() => {
      this.#holdTimer = null;
      this.heldTileId = null;
    }, HOLD_MS);
  }

  /**
   * Shows the tile a link led to from its top. The canvas calls it again whenever the layout changes, for a few
   * seconds: the tiles the camera passes load and take their real heights, which moves the tile. It stops as soon as
   * the owner pans or zooms.
   */
  holdLinkedTile(): void {
    const id = this.heldTileId;
    if (id === null) return;
    if (this.canvas.moving) {
      this.heldTileId = null;
      return;
    }
    if (this.tile(id) !== null) untrack(() => this.#showTile(id));
  }

  #showTile(tileId: string): void {
    this.#settle(() => {
      const box = this.tile(tileId);
      if (box) this.canvas.show(box);
    });
  }

  /** A page or a tile's bar was pressed: that tile is the one in use. While an element is being picked nothing changes. */
  useTile(tileId: string): void {
    if (this.commentText.trim() === "" && this.commentDraft && !this.commentMode) this.cancelComment();
    if (!this.commentMode) this.activateTile(tileId);
  }

  /** Empty canvas was clicked. */
  useNothing(): void {
    this.releaseTile();
    this.selectTile(null);
    if (this.threadId === null) this.#setChatPlace(null);
  }

  /** Makes one tile the one in use. */
  activateTile(tileId: string): void {
    this.selectTile(tileId);
    this.activeTileId = tileId;
    this.#chatAtTile(tileId);
  }

  #chatAtTile(tileId: string): void {
    const spec = this.tile(tileId)?.spec;
    if (spec) this.#setChatPlace(chatPlaceOf(spec.sourceId));
  }

  releaseTile(): void {
    this.activeTileId = null;
  }

  /** Returns to the canvas and brings a page group or a frame into view. */
  reveal(sourceId: string, cover = 0): void {
    this.closeFullWidth();
    this.focusId = null;
    this.releaseTile();
    const page = this.pages.find(({ id }) => id === sourceId);
    this.#setChatPlace(page ? page.frames[0]?.route?.id ?? screenTileId(page.id) : chatPlaceOf(sourceId));
    this.#settle(() => {
      const box = this.layout.frames.find(({ plan }) => plan.sourceId === sourceId)
        ?? this.layout.groups.find(({ id }) => id === sourceId);
      if (box) this.canvas.show(box, cover);
    });
    this.#chatView = this.canvas.view;
  }

  setFocus(sourceId: string | null): void {
    this.focusId = sourceId;
    this.activeTileId = null;
    this.#fitted = false;
    queueMicrotask(() => this.fitOnce());
  }

  setCommentMode(on: boolean): void {
    this.setPicking(on ? "comment" : null);
  }

  setPicking(tool: PickTool | null): void {
    if (tool !== null && this.commentDraft !== null) {
      if (this.commentText.trim() !== "") {
        this.say("Send or cancel your comment first.");
        return;
      }
      this.cancelComment();
      if (this.commentDraft !== null) return;
    }
    this.picking = tool;
    if (tool !== null) this.activeTileId = null;
  }

  /** Escape: leave the innermost mode. Returns true when something was left. */
  escape(): boolean {
    if (this.commentDraft !== null && !this.commentSending) {
      this.cancelComment();
      return true;
    }
    if (this.comparedFrame !== null) {
      this.comparing = null;
      return true;
    }
    if (this.commentMode) {
      this.setCommentMode(false);
      return true;
    }
    if (this.fullVisit !== null) {
      this.closeFullWidth();
      return true;
    }
    if (this.activeTileId !== null) {
      this.releaseTile();
      return true;
    }
    if (this.focusId !== null) {
      this.setFocus(null);
      return true;
    }
    if (this.fullView) {
      this.setFullView(false);
      return true;
    }
    return false;
  }

  setPageView(screen: string, view: PageView): void {
    this.pageViews = { ...this.pageViews, [screen]: view };
    if (this.fullVisit !== null && this.fullScreen(this.fullVisit) === screen) {
      const entry = this.#fullEntries[this.#fullIndex]!;
      this.#fullEntries = this.#fullEntries.map((each) => each === entry ? { ...entry, visit: { ...entry.visit, view } } : each);
    }
    if (this.tile(this.activeTileId) === null) this.releaseTile();
    if (this.tile(this.selectedTileId) === null) this.selectTile(null);
    try {
      if (this.#viewsKey !== null) this.#storage?.setItem(this.#viewsKey, JSON.stringify(this.pageViews));
    } catch { /* The new view still applies in this tab. */ }
  }

  /* ---- Layout file ---- */

  #saveLayout(change: (layout: LayoutFile) => LayoutFile, failure: string): Promise<boolean> {
    this.#layoutSaved = this.#layoutSaved.then(async () => {
      try {
        await this.#loading;
        if (this.project.error !== null) await (this.#loading = this.project.load());
        // The whole layout is written, so it must be the one the daemon has.
        if (this.project.layout === null || this.project.error !== null || this.socket === "reconnecting") throw new Error("The canvas is not up to date with the project. Try again in a moment.");
        await this.project.saveLayout(change(this.project.layout));
        return true;
      } catch (error) {
        this.say(messageOf(error, failure), "danger");
        return false;
      }
    });
    return this.#layoutSaved;
  }

  hide(sourceId: string): Promise<boolean> {
    if (this.focusId === sourceId) this.focusId = null;
    if (this.fullVisit?.sourceId === sourceId) this.closeFullWidth();
    return this.#saveLayout((layout) => withHidden(layout, sourceId, true), "The tile could not be hidden.");
  }

  unhide(sourceId: string): Promise<boolean> {
    return this.#saveLayout((layout) => withHidden(layout, sourceId, false), "The tile could not be shown.");
  }

  /** Moves a frame up or down in its screen, which is also its place on the screen's whole page. */
  moveFrame(frameId: string, by: -1 | 1): Promise<boolean> {
    return this.#saveLayout((layout) => withFrameMoved(layout, this.project.frames, frameId, by), "The frame could not be moved.");
  }

  placeFrame(frameId: string, beforeId: string | null): Promise<boolean> {
    return this.#saveLayout((layout) => withFramePlaced(layout, this.project.frames, frameId, beforeId), "The frame could not be moved.");
  }

  /**
   * Gives a screen the path it will have in the app (`/pricing`), or takes it away with an empty one. Links to that
   * path in the previews then lead to the screen. Returns what to tell the owner when the path cannot be used.
   */
  async setScreenPath(screen: string, input: string): Promise<string | null> {
    const read = readScreenPath(input, this.project.layout, screen);
    if ("problem" in read) return read.problem;
    const failure = "The path could not be saved.";
    const saved = await this.#saveLayout((layout) => withScreenPath(layout, this.project.frames, screen, read.path), failure);
    // Saving the path can reorder the page, or absorb a live-only tile that was above it.
    if (saved && this.fullVisit === null) this.reveal(screen);
    return saved ? null : failure;
  }

  toggleWidth(width: number): Promise<boolean> {
    return this.#saveLayout((layout) => withWidthToggled(layout, width), "The widths could not be saved.");
  }

  /** Adds a route tile for a path such as `/pricing`. Returns a message when the path cannot be used. */
  async addRoute(path: string): Promise<string | null> {
    const route = routeTileForPath(path, this.project.layout?.routes ?? []);
    if (!route) return "Enter a path that starts with /, for example /pricing.";
    const saved = await this.#saveLayout((layout) => withRoute(layout, routeTileForPath(path, layout.routes) ?? route), "The route could not be added.");
    return saved ? null : "The route could not be added.";
  }

  check(): Promise<CheckResult> {
    return this.#api.check();
  }

  async copyScreenshot(spec: TileSpec): Promise<void> {
    try {
      const hasVariants = Object.keys(spec.variants).length > 0;
      const result = await this.#api.screenshot({ id: spec.kind === "route" ? spec.urlPath : spec.sourceId, widths: [Math.min(3840, Math.max(240, spec.width))], ...(hasVariants ? { variants: spec.variants } : {}) });
      const shot = result.shots.find(({ width }) => width === spec.width) ?? result.shots[0];
      if (!shot) {
        this.say(result.unavailableReason ?? "No screenshot came back.", "danger");
        return;
      }
      await this.#copyImage(pngBlob(shot.pngBase64));
      this.say(`Screenshot of ${spec.name} at ${spec.width} copied.`);
    } catch (error) {
      this.say(messageOf(error, "The screenshot could not be copied."), "danger");
    }
  }

  /** A live picture is useful only at the same tile and for the turn that produced the result. */
  observeTurnPictures(): void {
    if (this.threads.connection !== "ready") return;
    const { threads, turns } = this.threads;
    const running = threads.flatMap((thread) => {
      const turn = turns.get(thread.id);
      return turn && (turn.status === "running" || turn.status === "awaiting-approval") ? [{ thread, id: turn.turnId }] : [];
    });
    const previous = this.#observedTurns;
    this.#observedTurns = new Set(running.map(({ id }) => id));
    untrack(() => {
      const relevant = new Set([...this.#observedTurns ?? [], ...threads.map(({ lastTurnId }) => lastTurnId)]);
      const kept = [...this.turnPictures].filter(([id]) => relevant.has(id));
      if (kept.length !== this.turnPictures.size) this.turnPictures = new Map(kept);
      // A turn already running when the page first connects may already have changed the file.
      if (previous === null) return;
      for (const { thread, id } of running) {
        if (!previous.has(id)) void this.#captureBefore(thread, id);
      }
    });
  }

  async #captureBefore(thread: Thread, turnId: string): Promise<void> {
    const frameId = anchorFrameId(thread);
    if (frameId === null) return;
    const candidates = this.layout.tiles.filter(({ spec }) => spec.frameId === frameId && this.tiles.runtime(spec.id).status === "ready");
    const tile = candidates.find(({ spec }) => spec.id === anchorTileId(thread))
      ?? candidates.find(({ spec }) => spec.width === thread.anchor?.viewportWidth)
      ?? candidates.at(-1);
    if (!tile) return;
    const shot = await this.tiles.capture(tile.spec.id, "#designplane-frame");
    const current = this.threads.byId(thread.id);
    if ("png" in shot && (this.#observedTurns?.has(turnId) || current?.lastTurnId === turnId)) {
      this.turnPictures = new Map(this.turnPictures).set(turnId, { tileId: tile.spec.id, image: shot.png });
    }
  }

  /* ---- Threads and the panel ---- */

  chatDrafts(): Map<string, string> {
    const place = this.chatPlace;
    const stored = this.#chatDrafts.get(place);
    if (stored) return stored;
    const drafts = new Map<string, string>();
    this.#chatDrafts.set(place, drafts);
    return drafts;
  }

  #pointChatAt(place: string | null): void {
    this.chatPlace = place;
    this.#chatView = this.canvas.view;
  }

  #setChatPlace(place: string | null): void {
    const previous = this.chatPlace;
    this.#pointChatAt(place);
    if (place === previous) return;
    const thread = this.threads.byId(this.threadId);
    if (thread && threadPlace(thread) === place) return;
    this.#dropPending();
    this.threadId = null;
    this.threadKind = "chat";
    this.panelTab = "chat";
  }

  setPanelWidth(width: number): void {
    this.panelWidth = clampPanelWidth(width);
    try {
      this.#storage?.setItem(PANEL_WIDTH_KEY, String(this.panelWidth));
    } catch { /* Storage is blocked: the width lasts for this visit. */ }
  }

  setFullView(on: boolean): void {
    this.fullView = on;
    this.fullPanelOpen = false;
  }

  togglePanel(): void {
    if (this.fullView) {
      this.fullPanelOpen = !this.fullPanelOpen;
      if (this.fullPanelOpen) this.panelOpen = true;
    } else this.panelOpen = !this.panelOpen;
  }

  showThreads(): void {
    this.panelOpen = true;
    if (this.fullView) this.fullPanelOpen = true;
    this.panelTab = "threads";
  }

  openThread(threadId: string): void {
    this.#dropPending();
    const thread = this.threads.byId(threadId);
    this.threadId = threadId;
    this.threadKind = thread?.kind ?? "chat";
    if (thread) this.#pointChatAt(threadPlace(thread));
    this.panelOpen = true;
    if (this.fullView) this.fullPanelOpen = true;
    this.panelTab = "chat";
  }

  /** Opens the chat on a thread that does not exist yet; the chat creates it with the first message. */
  startThread(kind: ThreadKind, context: MessageContext | null = null): void {
    this.#dropPending();
    this.threadId = null;
    this.threadKind = kind;
    this.pendingContext = context;
    this.panelOpen = true;
    if (this.fullView) this.fullPanelOpen = true;
    this.panelTab = "chat";
  }

  /** The open thread was listed and is not any more: it was deleted here or in another tab. */
  leaveDeletedThread(): void {
    const id = this.threadId;
    const listed = this.threads.byId(id) !== null;
    if (id === null || this.threads.connection !== "ready") return;
    if (listed) this.#listedThread = id;
    else if (id === this.#listedThread) {
      this.threadId = null;
      this.threadKind = this.pendingContext === null ? "chat" : "comment";
    }
  }

  threadCreated(thread: Pick<Thread, "id" | "kind">): void {
    this.threadId = thread.id;
    this.threadKind = thread.kind;
  }

  /** The owner removed the picked element from the message, or sent it. */
  clearPending(): void {
    if (this.fullView && this.pendingContext !== null) this.fullPanelOpen = false;
    this.#dropPending();
  }

  #dropPending(): void {
    if (this.pendingContext !== null) this.tiles.broadcast({ type: "clear-pick" });
    this.pendingContext = null;
    this.pendingScreenshot = null;
  }

  /** Comment writes beside the element. Select attaches it to a message in the panel. */
  async picked(tile: TileSpec, picked: PickedMessage): Promise<void> {
    const tool = this.picking;
    const spec = this.#frameOfPick(tile, picked);
    const slots = this.tiles.runtime(spec.id).slots;
    const context = buildMessageContext(spec, picked, slots);
    // Asked for first: letting go of an element picked before makes the page forget this one too.
    const captured = this.tiles.capture(spec.id, null);
    this.setPicking(null);
    this.selectedTileId = spec.id;
    void this.#api.setSelection(buildSelection(spec, picked, slots, this.#now())).catch(() => undefined);

    if (tool === "comment") {
      this.#dropPending();
      this.commentText = "";
      const screenshot = captured.then((shot) => "png" in shot ? shot.png : null);
      this.commentDraft = { context, screenshot };
      if (this.panelOpen) this.panelTab = "chat";
      if (this.fullView) {
        this.panelOpen = true;
        this.fullPanelOpen = true;
      }
      return;
    }

    this.#setChatPlace(spec.frameId ?? chatPlaceOf(spec.sourceId));
    const thread = this.threads.byId(this.threadId);
    if ((thread?.anchor?.surface?.frameId && thread.anchor.surface.frameId === spec.frameId)
      || thread?.anchor?.surface?.tileId === spec.id) {
      this.#dropPending();
      this.pendingContext = context;
      this.panelOpen = true;
      if (this.fullView) this.fullPanelOpen = true;
      this.panelTab = "chat";
    } else {
      this.startThread("comment", context);
    }
    const shot = await captured;
    // The owner may have moved on while the page was drawing itself.
    if (this.pendingContext !== context) return;
    this.pendingScreenshot = "png" in shot ? shot.png : null;
  }

  cancelComment(): void {
    if (this.commentDraft === null || this.commentSending) return;
    this.#clearComment();
  }

  #clearComment(): void {
    this.tiles.broadcast({ type: "clear-pick" });
    this.commentDraft = null;
    this.commentText = "";
    this.commentError = null;
    this.#commentThread = null;
  }

  async sendComment(): Promise<void> {
    const draft = this.commentDraft;
    const text = this.commentText.trim();
    if (!draft || !text || this.commentSending) return;
    this.commentSending = true;
    this.commentError = null;
    try {
      if (!this.#commentThread) {
        const defaults = this.client.getState().defaults;
        const recipient = defaults?.recipient ?? this.threads.recipient;
        const agent = recipient === "outside" ? null : defaults?.agent ?? null;
        const thread = await this.client.createThread({ kind: "comment", anchor: draft.context, agent, recipient });
        this.#commentThread = { id: thread.id, runAgent: agent !== null };
      }
      const { id, runAgent } = this.#commentThread;
      const screenshot = await draft.screenshot;
      const sent = await this.client.postMessage(id, { text, context: draft.context, runAgent, screenshots: screenshot ? [screenshot] : [] });
      this.#clearComment();
      this.#dropPending();
      this.#pointChatAt(threadPlace({ anchor: draft.context }));
      this.threadCreated(sent);
      this.threadKind = "comment";
      this.panelTab = "chat";
      if (this.fullView) this.fullPanelOpen = false;
      else this.panelOpen = true;
    } catch (error) {
      this.commentError = messageOf(error, "The comment could not be sent.");
    } finally {
      this.commentSending = false;
    }
  }

  /** A pick on a screen's whole page belongs to the frame whose file the element comes from, when it names one. */
  #frameOfPick(spec: TileSpec, picked: PickedMessage): TileSpec {
    const path = picked.target.sourceLocation?.path;
    const frame = spec.kind === "screen" && path ? this.project.frames.find(({ filePath, screen }) => filePath === path && screenTileId(screen) === spec.sourceId) : undefined;
    return frame ? { ...spec, frameId: frame.id, filePath: frame.filePath } : spec;
  }

  askChoice(plan: FramePlan, variant: string, at?: TileSpec): void {
    // Side by side, the row ends with the live page, which has no variants to choose from.
    const spec = at ?? plan.rows[0]?.filter(({ frameId }) => frameId !== null).at(-1);
    if (!spec || !plan.variantSlot?.variants.includes(variant)) return;
    if (this.threads.workingFrames.has(plan.sourceId)) {
      this.say("An agent is changing this frame. Pick the winner when it is done.");
      return;
    }
    this.pendingChoice = { spec, frameName: plan.frame?.name ?? spec.name, slot: plan.variantSlot.slot, variant, options: plan.variantSlot.variants };
  }

  /** Chooses who gets the messages of this project. The daemon keeps the choice and refuses its own agent while it is "outside". */
  async setRecipient(recipient: Recipient): Promise<void> {
    try {
      await this.client.setRecipient(recipient);
    } catch (error) {
      this.say(messageOf(error, "The choice could not be saved."), "danger");
    }
  }

  /** Creates the "choose winner" thread, posts its message and starts the agent when one is set as the default. */
  async confirmChoice(): Promise<void> {
    const choice = this.pendingChoice;
    if (!choice) return;
    this.pendingChoice = null;
    const { spec, slot, variant, options } = choice;
    const now = this.plan.flatMap(({ frames }) => frames).find(({ sourceId }) => sourceId === spec.sourceId)?.variantSlot;
    if (this.threads.workingFrames.has(spec.sourceId) || now?.slot !== slot || now.variants.join("\n") !== options.join("\n")) {
      this.say("The options of this frame changed meanwhile. Look at them and pick the winner again.", "danger");
      return;
    }
    const context = buildChoiceContext(spec, slot, variant);
    const defaults = this.client.getState().defaults;
    const agent = defaults?.agent ?? null;
    const outside = defaults?.recipient === "outside";
    try {
      const thread = await this.client.createThread({ kind: "choose_variant", title: `Keep ${variant} for ${slot}`, anchor: context, choice: { slot, variant }, agent, recipient: this.threads.recipient });
      this.comparing = null;
      this.openThread(thread.id);
      await this.client.postMessage(thread.id, { text: choiceMessage(slot, variant), context, runAgent: agent !== null && !outside });
      if (agent === null && !outside) this.say("No agent is set yet. Pick one in the chat and send a message to start.");
    } catch (error) {
      this.say(messageOf(error, "The thread could not be started."), "danger");
    }
  }
}
