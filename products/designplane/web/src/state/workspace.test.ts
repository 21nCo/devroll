import type { CaptureParentMessage, Frame, LayoutFile, Selection } from "@designplane/core";
import type { Thread } from "@devroll/iteration";
import type { IterationClient, IterationState } from "@devroll/iteration/client";
import { render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import type { PickedMessage } from "../canvas/comment";
import { frame, layoutFile, slot, thread } from "../canvas/fixtures";
import type { DesignplaneApi } from "../lib/api";
import type { EventStream, EventStreamStatus } from "../lib/events";
import type { UpdateCheck } from "../lib/update";
import type { CaptureResult, TileBridge } from "./tiles.svelte";
import { pebble } from "../places/test-support";
import Tile from "../canvas/Tile.svelte";
import { HANDSHAKE_TIMEOUT_MS } from "../canvas/tile-machine";
import { clampPanelWidth, PANEL_WIDTH_KEY, Workspace } from "./workspace.svelte";

const picked: PickedMessage = {
  type: "picked",
  pageUrl: "http://localhost:5173/__designplane/frame/landing/hero",
  target: { selector: "h1", textExcerpt: "Title", boundingBox: { x: 8, y: 16, width: 200, height: 40 }, sourceLocation: null },
};
const png = new Blob(["png"], { type: "image/png" });

function fakeApi(overrides: Partial<DesignplaneApi> = {}): DesignplaneApi {
  return {
    info: vi.fn(async () => ({ schemaVersion: 1 as const, name: "shop", root: "/projects/shop", framesDirectory: "src/design", devServerOrigin: "http://localhost:5173", frameworks: ["svelte" as const], version: "0.0.1", agentChat: true })),
    frames: vi.fn(async () => [frame("landing/hero")]),
    layout: vi.fn(async () => layoutFile()),
    setLayout: vi.fn(async (layout: LayoutFile) => layout),
    places: vi.fn(async () => ({ plugins: [], brands: [], problems: [] })),
    check: vi.fn(async () => ({ ok: true, problems: [] })),
    screenshot: vi.fn(async () => ({ shots: [{ width: 1440, pngBase64: btoa("png") }], unavailableReason: null })),
    selection: vi.fn(async () => null),
    setSelection: vi.fn<(selection: Selection | null) => Promise<void>>(async () => undefined),
    ...overrides,
  };
}

function fakeEvents(): EventStream {
  return { status: "closed", subscribe: () => () => undefined, onStatus: () => () => undefined, onReconnect: () => () => undefined, start: () => undefined, close: () => undefined };
}

function fakeClient(state: Partial<IterationState> = {}, overrides: Partial<IterationClient> = {}): IterationClient {
  const full: IterationState = { threads: [], turns: new Map(), homes: [], defaults: null, connection: "ready", ...state };
  return {
    getState: () => full,
    subscribe: () => () => undefined,
    refresh: vi.fn(async () => undefined),
    createThread: vi.fn(async (request: { kind: Thread["kind"] }) => thread("thread-new", { kind: request.kind })),
    postMessage: vi.fn(async () => thread("thread-new")),
    ...overrides,
  } as unknown as IterationClient;
}

function bridge(capture: (selector: string | null) => Promise<CaptureResult> = async () => ({ png })): TileBridge & { sent: CaptureParentMessage[] } {
  const sent: CaptureParentMessage[] = [];
  return { sent, send: (message) => void sent.push(message), capture: (selector) => capture(selector) };
}

function workspace(options: { api?: DesignplaneApi; client?: IterationClient; storage?: Pick<Storage, "getItem" | "setItem"> | null; events?: EventStream; update?: UpdateCheck } = {}) {
  const api = options.api ?? fakeApi();
  const client = options.client ?? fakeClient();
  const copyImage = vi.fn<(png: Blob) => Promise<void>>(async () => undefined);
  const ws = new Workspace({ api, client, events: options.events ?? fakeEvents(), ...(options.update ? { update: options.update } : {}), now: () => new Date("2026-03-04T05:06:07.000Z"), copyImage, storage: options.storage ?? null });
  return { ws, api, client, copyImage };
}

async function loaded(options: Parameters<typeof workspace>[0] = {}) {
  const made = workspace(options);
  await made.ws.project.load();
  return made;
}

const specOf = (ws: Workspace, id: string) => ws.tile(id)!.spec;

describe("the panel at the start", () => {
  it("is closed in a narrow window, and stays open once a person opened it", async () => {
    const width = window.innerWidth;
    try {
      window.innerWidth = 1440;
      expect(workspace().ws.panelOpen).toBe(true);
      window.innerWidth = 820;
      const { ws } = workspace();
      expect(ws.panelOpen).toBe(false);
      ws.togglePanel();
      await ws.reload();
      window.dispatchEvent(new Event("resize"));
      expect(ws.panelOpen).toBe(true);
    } finally {
      window.innerWidth = width;
    }
  });
});

describe("comment flow", () => {
  it("opens a comment beside the picked element with a capture of it", async () => {
    const { ws, api } = await loaded();
    const tile = bridge();
    ws.tiles.attach("landing/hero@768", tile);
    ws.tiles.update("landing/hero@768", "landing/hero", { status: "ready", slots: [slot("cta", ["a", "b"], "a", "b")], documentHeight: 900, title: "Hero", error: null });
    ws.panelOpen = false;
    ws.setCommentMode(true);

    await ws.picked(specOf(ws, "landing/hero@768"), picked);

    expect(ws.commentMode).toBe(false);
    expect(ws.panelOpen).toBe(false);
    expect(ws.panelTab).toBe("threads");
    expect(ws.threadId).toBeNull();
    expect(ws.commentDraft?.context).toEqual({
      pageUrl: picked.pageUrl,
      target: picked.target,
      activeVariants: { cta: "b" },
      viewportWidth: 768,
      surface: { tileId: "landing/hero@768", frameId: "landing/hero", filePath: "src/design/landing/hero.frame.svelte" },
    });
    expect(await ws.commentDraft?.screenshot).toEqual({ png });
    expect(api.setSelection).toHaveBeenCalledWith({
      tileId: "landing/hero@768", frameId: "landing/hero", filePath: "src/design/landing/hero.frame.svelte", pageUrl: picked.pageUrl,
      viewportWidth: 768, activeVariants: { cta: "b" }, target: picked.target, at: "2026-03-04T05:06:07.000Z",
    });
  });

  it("retries a failed canvas comment on the same outside thread", async () => {
    const postMessage = vi.fn<IterationClient["postMessage"]>()
      .mockRejectedValueOnce(new Error("Try again"))
      .mockResolvedValueOnce(thread("thread-new", { kind: "comment" }));
    const client = fakeClient({ defaults: { agent: null, recipient: "outside" } }, { postMessage });
    const { ws } = await loaded({ client });
    ws.tiles.attach("landing/hero@390", bridge());
    ws.setPicking("comment");
    await ws.picked(specOf(ws, "landing/hero@390"), picked);
    const context = ws.commentDraft?.context;
    ws.commentText = "Shorten the headline";
    await ws.sendComment();
    expect(ws.commentError).toBe("Try again");
    expect(ws.commentText).toBe("Shorten the headline");

    await ws.sendComment();
    expect(client.createThread).toHaveBeenCalledExactlyOnceWith({ kind: "comment", anchor: context, agent: null, recipient: "outside" });
    expect(postMessage).toHaveBeenLastCalledWith("thread-new", { text: "Shorten the headline", context, runAgent: false, screenshots: [png] });
    expect(ws.commentDraft).toBeNull();
    expect(ws.threadId).toBe("thread-new");
  });

  it("asks the tile for the picked element, not for a selector", async () => {
    const { ws } = await loaded();
    const capture = vi.fn<(selector: string | null) => Promise<CaptureResult>>(async () => ({ png }));
    ws.tiles.attach("landing/hero@390", bridge(capture));
    await ws.picked(specOf(ws, "landing/hero@390"), picked);
    expect(capture).toHaveBeenCalledWith(null);
  });

  it("keeps the comment without a screenshot when the page cannot be captured", async () => {
    const { ws } = await loaded();
    ws.tiles.attach("landing/hero@390", bridge(async () => ({ reason: "Canvas is tainted" })));
    await ws.picked(specOf(ws, "landing/hero@390"), picked);
    expect(ws.pendingContext?.viewportWidth).toBe(390);
    expect(ws.pendingScreenshot).toBeNull();

    ws.tiles.attach("landing/hero@1440", bridge(async () => { throw new Error("timed out"); }));
    await ws.picked(specOf(ws, "landing/hero@1440"), picked);
    expect(ws.pendingContext?.viewportWidth).toBe(1440);
    expect(ws.pendingScreenshot).toBeNull();
  });

  it("still opens the thread when the tile is not loaded or the selection cannot be stored", async () => {
    const { ws } = await loaded({ api: fakeApi({ setSelection: vi.fn(async () => { throw new Error("offline"); }) }) });
    await ws.picked(specOf(ws, "landing/hero@390"), picked);
    expect(ws.pendingContext).not.toBeNull();
    expect(ws.pendingScreenshot).toBeNull();
  });

  it("does not attach a capture that arrives after the owner moved on", async () => {
    const { ws } = await loaded();
    let finish: (result: CaptureResult) => void = () => undefined;
    ws.tiles.attach("landing/hero@390", bridge(() => new Promise<CaptureResult>((resolve) => { finish = resolve; })));
    const pending = ws.picked(specOf(ws, "landing/hero@390"), picked);
    ws.openThread("thread-other");
    finish({ png });
    await pending;
    expect(ws.pendingContext).toBeNull();
    expect(ws.pendingScreenshot).toBeNull();
    expect(ws.threadId).toBe("thread-other");
  });

  it("clears the highlight in every tile when the picked element is dropped or sent", async () => {
    const { ws } = await loaded();
    const first = bridge();
    const second = bridge();
    ws.tiles.attach("landing/hero@390", first);
    ws.tiles.attach("landing/hero@768", second);
    await ws.picked(specOf(ws, "landing/hero@390"), picked);
    ws.clearPending();
    expect(ws.pendingContext).toBeNull();
    expect(ws.pendingScreenshot).toBeNull();
    expect(first.sent).toEqual([{ type: "clear-pick" }]);
    expect(second.sent).toEqual([{ type: "clear-pick" }]);
    ws.clearPending();
    expect(first.sent).toHaveLength(1);
  });

  it("keeps the screenshot of a second element picked before the first was sent", async () => {
    const { ws } = await loaded();
    let element = true;
    const tile: TileBridge = {
      send: (message) => { if (message.type === "clear-pick") element = false; },
      capture: async () => (element ? { png } : { reason: "No element is picked." }),
    };
    ws.tiles.attach("landing/hero@390", tile);
    await ws.picked(specOf(ws, "landing/hero@390"), picked);
    element = true;
    await ws.picked(specOf(ws, "landing/hero@390"), picked);
    expect(ws.pendingScreenshot).toBe(png);
  });

  it("keeps a comment with text when a tool is chosen", async () => {
    const { ws } = await loaded();
    ws.setPicking("comment");
    await ws.picked(specOf(ws, "landing/hero@390"), picked);
    ws.commentText = "Shorten this";
    ws.setPicking("select");
    expect(ws.commentText).toBe("Shorten this");
    expect(ws.commentDraft).not.toBeNull();
    expect(ws.picking).toBeNull();
    expect(ws.notice?.text).toBe("Send or cancel your comment first.");
    ws.commentText = " ";
    ws.setPicking("select");
    expect(ws.commentDraft).toBeNull();
    expect(ws.picking).toBe("select");
  });

  it("leaves a thread that was deleted, and waits for one that is not listed yet", async () => {
    const state: Partial<IterationState> = { threads: [thread("thread-a", { kind: "comment" })] };
    let told: (state: IterationState) => void = () => undefined;
    const client = fakeClient();
    const full = { ...client.getState(), ...state };
    const { ws } = await loaded({ client: { ...client, getState: () => ({ ...full }), subscribe: (listener: typeof told) => { told = listener; return () => undefined; } } as IterationClient });
    const stop = ws.threads.follow();
    ws.openThread("thread-new");
    ws.leaveDeletedThread();
    expect(ws.threadId).toBe("thread-new");
    ws.openThread("thread-a");
    ws.leaveDeletedThread();
    expect(ws.threadId).toBe("thread-a");
    full.threads = [];
    told({ ...full });
    ws.leaveDeletedThread();
    expect(ws.threadId).toBeNull();
    expect(ws.threadKind).toBe("chat");
    stop();
  });

  it("follows the thread the chat creates", () => {
    const { ws } = workspace();
    ws.startThread("comment");
    ws.threadCreated({ id: "thread-made", kind: "comment" });
    expect(ws.threadId).toBe("thread-made");
    expect(ws.threadKind).toBe("comment");
  });
});

describe("lazy mounting", () => {
  it("loads only the tiles near the viewport and follows the camera", async () => {
    const frames = Array.from({ length: 12 }, (_, index) => frame(`shop/card-${index}`));
    const { ws } = await loaded({ api: fakeApi({ frames: vi.fn(async () => frames), layout: vi.fn(async () => layoutFile({ widths: [390], tiles: { "screen:shop": { hidden: true } } })) }) });
    expect(ws.layout.tiles).toHaveLength(12);
    ws.refreshLiveTiles(0);
    expect(ws.liveTileIds.size).toBe(0);

    ws.canvas.viewport = { width: 1000, height: 800 };
    ws.refreshLiveTiles(0);
    expect([...ws.liveTileIds]).toEqual(["shop/card-0@390", "shop/card-1@390"]);

    const last = ws.tile("shop/card-11@390")!;
    ws.canvas.view = { x: 0, y: -last.y, zoom: 1 };
    ws.refreshLiveTiles(1000);
    expect(ws.liveTileIds.has("shop/card-11@390")).toBe(true);
    expect(ws.liveTileIds.has("shop/card-0@390")).toBe(true);
    ws.refreshLiveTiles(60_000);
    expect(ws.liveTileIds.has("shop/card-0@390")).toBe(false);
    expect(ws.liveTileIds.has("shop/card-11@390")).toBe(true);
  });

  it("never keeps more than 24 pages loaded", async () => {
    const frames = Array.from({ length: 40 }, (_, index) => frame(`shop/card-${index}`));
    const { ws } = await loaded({ api: fakeApi({ frames: vi.fn(async () => frames), layout: vi.fn(async () => layoutFile({ widths: [390] })) }) });
    // At 10% a tall window shows all forty tiles at once.
    ws.canvas.viewport = { width: 1000, height: 4000 };
    ws.canvas.view = { x: 0, y: 0, zoom: 0.1 };
    ws.refreshLiveTiles(0);
    expect(ws.liveTileIds.size).toBe(24);
  });
});

describe("zoom and fit", () => {
  const cards = Array.from({ length: 4 }, (_, index) => frame(`shop/card-${index}`));
  const shop = () => loaded({ api: fakeApi({ frames: vi.fn(async () => cards), layout: vi.fn(async () => layoutFile({ widths: [390] })) }) });

  it("keeps the spot under the pointer where it is, although the label rows above it take another share of the canvas", async () => {
    const { ws } = await shop();
    ws.canvas.viewport = { width: 1000, height: 800 };
    const before = ws.tile("shop/card-2@390")!;
    // The page of the third tile starts 300 pixels down the screen; the pointer is 100 pixels into it.
    ws.canvas.view = { x: 0, y: 300 - (before.y + before.headerHeight), zoom: 1 };
    ws.zoomAt({ x: 100, y: 400 }, 0.5);
    const after = ws.tile("shop/card-2@390")!;
    const { view } = ws.canvas;
    expect(view.zoom).toBe(0.5);
    expect(after.headerHeight).toBe(before.headerHeight * 2);
    expect((after.y + after.headerHeight + 100) * view.zoom + view.y).toBeCloseTo(400);
    expect(100 * view.zoom + view.x).toBeCloseTo(100);
  });

  it("fits every tile when they can fit, and otherwise shows them from the top at the width that fits", async () => {
    const { ws } = await shop();
    ws.canvas.viewport = { width: 1000, height: 4000 };
    ws.fitAll();
    expect(ws.layout.bounds.height * ws.canvas.view.zoom).toBeLessThanOrEqual(4000 - 96 + 1);

    // The label rows keep their size on screen, so a short window cannot hold every frame at any zoom.
    ws.canvas.viewport = { width: 1000, height: 800 };
    ws.fitAll();
    const { view } = ws.canvas;
    const { bounds } = ws.layout;
    expect(bounds.height * view.zoom).toBeGreaterThan(800 - 96);
    expect(bounds.width * view.zoom).toBeLessThanOrEqual(1000 - 96 + 1);
    expect(view.y + bounds.y * view.zoom).toBeCloseTo(48, 0);
  });
});

describe("variants", () => {
  it("switches the row at every width once the frame reports its slots, and offers the winner", async () => {
    const { ws } = await loaded();
    expect(ws.layout.tiles.map(({ spec }) => spec.id)).toEqual(["landing/hero@390", "landing/hero@768", "landing/hero@1440"]);
    ws.tiles.update("landing/hero@1440", "landing/hero", { status: "ready", slots: [slot("cta", ["solid", "ghost"])], documentHeight: 800, title: "Hero", error: null });
    expect(ws.layout.tiles.map(({ spec }) => spec.id)).toEqual(["landing/hero@390", "landing/hero@768", "landing/hero@1440"]);
    ws.showVariant("cta", "ghost");
    expect(ws.layout.tiles.map(({ spec }) => spec.id)).toEqual(["landing/hero@390~ghost", "landing/hero@768~ghost", "landing/hero@1440~ghost"]);

    const plan = ws.plan[0]!.frames[0]!;
    ws.askChoice(plan, "ghost");
    expect(ws.pendingChoice).toMatchObject({ slot: "cta", variant: "ghost", frameName: "hero" });
    expect(ws.pendingChoice?.spec.id).toBe("landing/hero@1440~ghost");
  });

  it("starts a choose_variant thread and runs the default agent after the owner confirms", async () => {
    const agent = { agent: "claude-code" as const, homeId: null, model: null, permission: "edit" as const };
    const client = fakeClient({ defaults: { agent } });
    const { ws } = await loaded({ client });
    ws.tiles.update("landing/hero@1440", "landing/hero", { status: "ready", slots: [slot("cta", ["solid", "ghost"])], documentHeight: 800, title: "Hero", error: null });
    ws.askChoice(ws.plan[0]!.frames[0]!, "ghost");
    expect(client.createThread).not.toHaveBeenCalled();

    await ws.confirmChoice();

    const context = {
      pageUrl: null, target: null, activeVariants: { cta: "ghost" }, viewportWidth: 1440,
      surface: { tileId: "landing/hero@1440", frameId: "landing/hero", filePath: "src/design/landing/hero.frame.svelte" },
    };
    expect(client.createThread).toHaveBeenCalledWith({ kind: "choose_variant", title: "Keep ghost for cta", anchor: context, choice: { slot: "cta", variant: "ghost" }, agent, recipient: "built-in" });
    expect(client.postMessage).toHaveBeenCalledWith("thread-new", { text: "Keep ghost for cta and remove the other options.", context, runAgent: true });
    expect(ws.pendingChoice).toBeNull();
    expect(ws.threadId).toBe("thread-new");
    expect(ws.panelTab).toBe("chat");
  });

  it("stores the message without running anything when no agent is set, and says what to do", async () => {
    const client = fakeClient();
    const { ws } = await loaded({ client });
    ws.tiles.update("landing/hero@1440", "landing/hero", { status: "ready", slots: [slot("cta", ["solid", "ghost"])], documentHeight: 800, title: "Hero", error: null });
    ws.askChoice(ws.plan[0]!.frames[0]!, "ghost");
    await ws.confirmChoice();
    expect(client.postMessage).toHaveBeenCalledWith("thread-new", expect.objectContaining({ runAgent: false }));
    expect(ws.notice?.text).toContain("Pick one in the chat");
  });

  it("sends no choice about options that changed while the question was open", async () => {
    const client = fakeClient();
    const { ws } = await loaded({ client });
    const report = (variants: string[]) => ws.tiles.update("landing/hero@1440", "landing/hero", { status: "ready", slots: [slot("cta", variants)], documentHeight: 800, title: "Hero", error: null });
    report(["solid", "ghost"]);
    ws.askChoice(ws.plan[0]!.frames[0]!, "ghost");
    report(["solid", "ghost", "outline"]);
    await ws.confirmChoice();
    expect(client.createThread).not.toHaveBeenCalled();
    expect(ws.pendingChoice).toBeNull();
    expect(ws.notice).toMatchObject({ tone: "danger" });
  });

  it("reports a thread that could not be started", async () => {
    const client = fakeClient({}, { createThread: vi.fn(async () => { throw new Error("The daemon answered 500."); }) });
    const { ws } = await loaded({ client });
    ws.tiles.update("landing/hero@1440", "landing/hero", { status: "ready", slots: [slot("cta", ["solid", "ghost"])], documentHeight: 800, title: "Hero", error: null });
    ws.askChoice(ws.plan[0]!.frames[0]!, "ghost");
    await ws.confirmChoice();
    expect(ws.notice).toEqual({ text: "The daemon answered 500.", tone: "danger" });
  });
});

describe("modes and layout", () => {
  it("leaves the innermost mode on Escape", async () => {
    const { ws } = await loaded();
    ws.setFocus("landing/hero");
    ws.activateTile("landing/hero@390");
    ws.setCommentMode(true);
    expect(ws.activeTileId).toBeNull();
    ws.activateTile("landing/hero@390");
    expect(ws.escape()).toBe(true);
    expect(ws.commentMode).toBe(false);
    expect(ws.escape()).toBe(true);
    expect(ws.activeTileId).toBeNull();
    expect(ws.escape()).toBe(true);
    expect(ws.focusId).toBeNull();
    expect(ws.escape()).toBe(false);
  });

  it("adds a route through the daemon and refuses a path that is not one", async () => {
    const { ws, api } = await loaded();
    await expect(ws.addRoute("pricing")).resolves.toContain("starts with /");
    expect(api.setLayout).not.toHaveBeenCalled();
    await expect(ws.addRoute("/pricing")).resolves.toBeNull();
    expect(api.setLayout).toHaveBeenCalledWith(layoutFile({ routes: [{ id: "route-pricing", title: "/pricing", urlPath: "/pricing" }] }));
    expect(ws.layout.tiles.some(({ spec }) => spec.id === "route-pricing@390")).toBe(true);
  });

  it("gives a screen its path through the daemon, and says why a path cannot be used", async () => {
    const frames = [frame("landing/hero"), frame("pricing/table")];
    const stored = layoutFile({ widths: [1440], screens: [{ name: "landing", path: "/", frames: ["landing/hero"] }, { name: "pricing", frames: ["pricing/table"] }] });
    const { ws, api } = await loaded({ api: fakeApi({ frames: vi.fn(async () => frames), layout: vi.fn(async () => stored) }) });
    await expect(ws.setScreenPath("pricing", "pricing")).resolves.toContain("starts with /");
    await expect(ws.setScreenPath("pricing", "/pricing?plan=pro")).resolves.toContain("no query");
    await expect(ws.setScreenPath("pricing", "/")).resolves.toBe("The landing screen already has /.");
    expect(api.setLayout).not.toHaveBeenCalled();

    await expect(ws.setScreenPath("pricing", " /pricing/ ")).resolves.toBeNull();
    expect(api.setLayout).toHaveBeenLastCalledWith({ ...stored, screens: [stored.screens[0], { name: "pricing", frames: ["pricing/table"], path: "/pricing" }] });
    expect(ws.project.layout?.screens[1]?.path).toBe("/pricing");

    await expect(ws.setScreenPath("landing", "")).resolves.toBeNull();
    expect(ws.project.layout?.screens[0]).toEqual({ name: "landing", frames: ["landing/hero"] });

    vi.mocked(api.setLayout).mockRejectedValueOnce(new Error("The daemon is not running."));
    await expect(ws.setScreenPath("landing", "/")).resolves.toBe("The path could not be saved.");
    expect(ws.notice).toEqual({ text: "The daemon is not running.", tone: "danger" });
  });

  it("goes to the screen a link in a tile leads to, marks its tile and lets it take the next click", async () => {
    vi.useFakeTimers();
    try {
      const frames = [frame("landing/hero"), frame("landing/nav"), frame("pricing/table")];
      const { ws } = await loaded({ api: fakeApi({ frames: vi.fn(async () => frames), layout: vi.fn(async () => layoutFile({ widths: [390, 1440] })) }) });
      ws.canvas.viewport = { width: 1600, height: 900 };
      ws.activateTile("screen:landing@1440");

      ws.followLink(specOf(ws, "screen:landing@1440"), { type: "navigate", screen: "pricing", path: "/pricing?plan=pro" });
      expect(ws.activeTileId).toBe("pricing/table@1440");
      expect(ws.selectedTileId).toBe("pricing/table@1440");
      expect(ws.flashTileId).toBe("pricing/table@1440");
      expect(ws.notice?.text).toBe("/pricing?plan=pro is the pricing screen: showing it.");
      // The tile is in view from its top.
      const box = ws.tile("pricing/table@1440")!;
      const { view } = ws.canvas;
      expect(box.y * view.zoom + view.y).toBeGreaterThanOrEqual(0);
      expect(box.y * view.zoom + view.y).toBeLessThan(900);
      expect(box.x * view.zoom + view.x).toBeGreaterThanOrEqual(0);
      vi.advanceTimersByTime(2000);
      expect(ws.flashTileId).toBeNull();

      // Tiles above it load and take their heights: the canvas keeps the tile where it showed it, for a while.
      const top = () => ws.tile("pricing/table@1440")!.y * ws.canvas.view.zoom + ws.canvas.view.y;
      const shown = top();
      ws.tiles.update("screen:landing@1440", null, { ...ws.tiles.runtime("screen:landing@1440"), status: "ready", documentHeight: 2400 });
      expect(top()).not.toBeCloseTo(shown);
      ws.holdLinkedTile();
      expect(top()).toBeCloseTo(shown);
      // Not once the owner moves the canvas, and not for ever.
      ws.canvas.pan(0, -40);
      ws.holdLinkedTile();
      expect(ws.heldTileId).toBeNull();
      expect(top()).toBeCloseTo(shown - 40);
      vi.advanceTimersByTime(500);
      ws.followLink(specOf(ws, "screen:landing@1440"), { type: "navigate", screen: "pricing", path: "/pricing" });
      expect(ws.heldTileId).toBe("pricing/table@1440");
      vi.advanceTimersByTime(6000);
      expect(ws.heldTileId).toBeNull();

      // Back from a frame's own tile at 390: the screen's whole page at that width, also out of a focused view.
      ws.setFocus("pricing/table");
      ws.followLink(specOf(ws, "pricing/table@390"), { type: "navigate", screen: "landing", path: "/" });
      expect(ws.focusId).toBeNull();
      expect(ws.activeTileId).toBe("screen:landing@390");

      await ws.hide("pricing/table");
      ws.followLink(specOf(ws, "screen:landing@390"), { type: "navigate", screen: "pricing", path: "/pricing" });
      expect(ws.activeTileId).toBe("screen:landing@390");
      expect(ws.notice?.text).toBe("/pricing is the pricing screen, which is hidden on the canvas.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a page on the first press, but not while an element is picked", async () => {
    const { ws } = await loaded();
    ws.useTile("pricing/table@1440");
    expect(ws.activeTileId).toBe("pricing/table@1440");
    expect(ws.selectedTileId).toBe("pricing/table@1440");
    ws.setCommentMode(true);
    ws.useTile("screen:landing@1440");
    expect(ws.activeTileId).toBeNull();
    expect(ws.selectedTileId).toBe("pricing/table@1440");
    ws.setCommentMode(false);
    ws.useNothing();
    expect(ws.selectedTileId).toBeNull();
  });

  it("follows a path to a matching tile or opens a live page at full width", async () => {
    const { ws } = await loaded();
    await ws.addRoute("/changelog");
    await ws.addRoute("/account");
    const tileOf = (path: string) => ws.layout.tiles.find(({ spec }) => spec.kind === "route" && spec.urlPath === path && spec.width === 1440)!.spec;
    const design = ws.layout.tiles.find(({ spec }) => spec.kind === "frame" && spec.width === 1440)!.spec;
    const { screen } = ws.project.frames.find(({ id }) => id === design.frameId)!;
    ws.followPath(design, "/changelog");
    expect(ws.activeTileId).toBe(tileOf("/changelog").id);

    ws.followPath(tileOf("/account"), "/account?tab=team");
    expect(ws.fullVisit?.path).toBe("/account?tab=team");
    expect(ws.layout.tiles[0]?.spec.urlPath).toBe("/account?tab=team");
    expect(ws.fullNeighbor(-1)?.path).toBe("/account");
    ws.goFull(-1);
    expect(ws.layout.tiles[0]?.spec.urlPath).toBe("/account");
    ws.goFull(1);
    expect(ws.layout.tiles[0]?.spec.urlPath).toBe("/account?tab=team");
    ws.closeFullWidth();
    expect(ws.fullVisit).toBeNull();
    expect(ws.fullNeighbor(-1)).toBeNull();

    ws.followPath(design, "/nowhere");
    expect(ws.fullVisit?.path).toBe("/nowhere");
    expect(ws.layout.tiles[0]?.spec.kind).toBe("route");
    expect(ws.layout.tiles[0]?.spec.urlPath).toBe("/nowhere");
    ws.closeFullWidth();

    expect(await ws.setScreenPath(screen, "/pricing")).toBeNull();
    ws.followPath(tileOf("/account"), "/pricing?plan=pro");
    const shown = ws.tile(ws.activeTileId)!.spec;
    expect(shown.kind).not.toBe("route");
    expect(shown.width).toBe(1440);
    expect(ws.notice?.text).toBe(`/pricing?plan=pro is the ${screen} screen: showing it.`);
  });

  it("hides a frame, lists it as hidden and shows it again", async () => {
    const { ws } = await loaded();
    await ws.hide("landing/hero");
    expect(ws.layout.tiles).toHaveLength(0);
    expect(ws.hidden).toEqual([{ id: "landing/hero", name: "landing/hero" }]);
    await ws.unhide("landing/hero");
    expect(ws.layout.tiles).toHaveLength(3);
    expect(ws.hidden).toEqual([]);
  });

  it("shows a screen whole, moves its frames through the daemon, and hides the whole page", async () => {
    const frames = [frame("landing/hero"), frame("landing/nav")];
    const { ws, api } = await loaded({ api: fakeApi({ frames: vi.fn(async () => frames), layout: vi.fn(async () => layoutFile({ widths: [1440], screens: [{ name: "landing", frames: ["landing/hero", "landing/nav"] }] })) }) });
    expect(ws.layout.tiles.map(({ spec }) => spec.id)).toEqual(["screen:landing@1440", "landing/hero@1440", "landing/nav@1440"]);
    expect(specOf(ws, "screen:landing@1440")).toMatchObject({ kind: "screen", urlPath: "/__designplane/screen/landing", frameId: null });

    await expect(ws.moveFrame("landing/nav", -1)).resolves.toBe(true);
    expect(api.setLayout).toHaveBeenCalledWith(layoutFile({ widths: [1440], screens: [{ name: "landing", frames: ["landing/nav", "landing/hero"] }] }));
    expect(ws.layout.tiles.map(({ spec }) => spec.id)).toEqual(["screen:landing@1440", "landing/nav@1440", "landing/hero@1440"]);

    await ws.copyScreenshot(specOf(ws, "screen:landing@1440"));
    expect(api.screenshot).toHaveBeenCalledWith({ id: "screen:landing", widths: [1440] });

    await ws.hide("screen:landing");
    expect(ws.layout.tiles.map(({ spec }) => spec.id)).toEqual(["landing/nav@1440", "landing/hero@1440"]);
    expect(ws.hidden).toEqual([{ id: "screen:landing", name: "landing (whole screen)" }]);
  });

  it("shows the variant the owner selected on the whole screen", async () => {
    const frames = [frame("landing/hero"), frame("landing/nav")];
    const { ws } = await loaded({ api: fakeApi({ frames: vi.fn(async () => frames), layout: vi.fn(async () => layoutFile({ widths: [1440] })) }) });
    ws.tiles.update("landing/hero@1440", "landing/hero", { status: "ready", slots: [slot("cta", ["solid", "ghost"])], documentHeight: 800, title: "Hero", error: null });
    expect(specOf(ws, "screen:landing@1440").variants).toEqual({});
    ws.showVariant("cta", "ghost");
    expect(specOf(ws, "screen:landing@1440").variants).toEqual({ cta: "ghost" });
    ws.selectTile("screen:landing@1440");
    expect(specOf(ws, "screen:landing@1440").variants).toEqual({ cta: "ghost" });
    ws.showVariant("cta", "solid");
    expect(specOf(ws, "screen:landing@1440").variants).toEqual({});
  });

  it("anchors a pick on the whole screen to the frame the element comes from", async () => {
    const frames = [frame("landing/hero"), frame("landing/nav")];
    const { ws, api } = await loaded({ api: fakeApi({ frames: vi.fn(async () => frames), layout: vi.fn(async () => layoutFile({ widths: [1440] })) }) });
    const target = { selector: "nav a", textExcerpt: "Docs", boundingBox: { x: 10, y: 20, width: 40, height: 16 } };
    const pageUrl = "http://localhost:5173/__designplane/screen/landing";
    await ws.picked(specOf(ws, "screen:landing@1440"), { type: "picked", pageUrl, target: { ...target, sourceLocation: { path: "src/design/landing/nav.frame.svelte", line: 4, column: 3 } } });
    expect(ws.pendingContext?.surface).toEqual({ tileId: "screen:landing@1440", frameId: "landing/nav", filePath: "src/design/landing/nav.frame.svelte" });
    expect(api.setSelection).toHaveBeenLastCalledWith(expect.objectContaining({ tileId: "screen:landing@1440", frameId: "landing/nav", filePath: "src/design/landing/nav.frame.svelte" }));
    // A page cannot name a frame of another screen.
    ws.project.receive({ type: "frames.changed", frames: [...frames, frame("pricing/table")] });
    await ws.picked(specOf(ws, "screen:landing@1440"), { type: "picked", pageUrl, target: { ...target, sourceLocation: { path: "src/design/pricing/table.frame.svelte", line: 1, column: 1 } } });
    expect(ws.pendingContext?.surface).toEqual({ tileId: "screen:landing@1440", frameId: null, filePath: null });
    // An element of a shared component, or one without a stamp, stays on the whole screen.
    await ws.picked(specOf(ws, "screen:landing@1440"), { type: "picked", pageUrl, target: { ...target, sourceLocation: { path: "src/lib/Button.svelte", line: 1, column: 1 } } });
    expect(ws.pendingContext?.surface).toEqual({ tileId: "screen:landing@1440", frameId: null, filePath: null });
  });

  it("applies rapid width toggles to the latest saved layout", async () => {
    const { ws } = await loaded({ api: fakeApi({ layout: vi.fn(async () => layoutFile({ widths: [390, 768, 1440] })) }) });
    await expect(Promise.all([ws.toggleWidth(390), ws.toggleWidth(768)])).resolves.toEqual([true, true]);
    expect(ws.project.layout?.widths).toEqual([1440]);
  });

  it("saves nothing over a layout it has not read", async () => {
    const api = fakeApi({ frames: vi.fn(async () => { throw new Error("offline"); }) });
    const { ws } = await loaded({ api });
    await expect(ws.toggleWidth(390)).resolves.toBe(false);
    expect(api.setLayout).not.toHaveBeenCalled();
    expect(ws.notice?.tone).toBe("danger");
  });

  it("saves nothing while the daemon's events are missing, and builds on what it reads after that", async () => {
    let setStatus: (status: EventStreamStatus) => void = () => undefined;
    let reconnect: () => void = () => undefined;
    const events = { ...fakeEvents(), onStatus: (listener: typeof setStatus) => { setStatus = listener; return () => undefined; }, onReconnect: (listener: () => void) => { const first = reconnect; reconnect = () => { first(); listener(); }; return () => undefined; } };
    const layout = vi.fn(async () => layoutFile({ widths: [390, 1440] }));
    const { ws, api } = workspace({ api: fakeApi({ layout }), events });
    ws.start();
    await vi.waitFor(() => expect(ws.project.status).toBe("ready"));
    setStatus("reconnecting");
    await expect(ws.toggleWidth(390)).resolves.toBe(false);
    expect(api.setLayout).not.toHaveBeenCalled();
    layout.mockImplementation(async () => layoutFile({ widths: [390, 768, 1440] }));
    setStatus("open");
    reconnect();
    await expect(ws.toggleWidth(390)).resolves.toBe(true);
    expect(api.setLayout).toHaveBeenCalledWith(expect.objectContaining({ widths: [768, 1440] }));
  });

  it("reads the project again when the events first open, for what changed before that", async () => {
    let setStatus: (status: EventStreamStatus) => void = () => undefined;
    const { ws, api } = workspace({ events: { ...fakeEvents(), onStatus: (listener) => { setStatus = listener; return () => undefined; } } });
    ws.start();
    setStatus("open");
    expect(api.layout).toHaveBeenCalledTimes(2);
  });

  it("keeps what an event said over an answer that was read before it", async () => {
    let answer: () => void = () => undefined;
    const slow = vi.fn(() => new Promise<Frame[]>((resolve) => { answer = () => resolve([frame("landing/hero")]); }));
    const { ws } = workspace({ api: fakeApi({ frames: slow }) });
    const loading = ws.project.load();
    ws.project.receive({ type: "layout.changed", layout: layoutFile({ widths: [768] }) });
    answer();
    await loading;
    expect(ws.project.layout?.widths).toEqual([768]);
    expect(ws.project.frames).toHaveLength(1);
  });

  it("lets an earlier load that ends late change nothing", async () => {
    const answers: (() => void)[] = [];
    const slow = vi.fn(() => new Promise<Frame[]>((resolve) => { const names = answers.length ? ["landing/new"] : ["landing/old"]; answers.push(() => resolve(names.map((name) => frame(name)))); }));
    const { ws } = workspace({ api: fakeApi({ frames: slow }) });
    const loads = [ws.project.load(), ws.project.load()];
    answers[1]!();
    await loads[1];
    answers[0]!();
    await loads[0];
    expect(ws.project.frames.map(({ id }) => id)).toEqual(["landing/new"]);
  });

  it("gives two routes added at once an id each", async () => {
    const { ws } = await loaded();
    await expect(Promise.all([ws.addRoute("/a-b"), ws.addRoute("/a/b")])).resolves.toEqual([null, null]);
    expect(ws.project.layout?.routes.map(({ id }) => id)).toEqual(["route-a-b", "route-a-b-2"]);
  });

  it("knows of every text that a reload would lose", async () => {
    const { ws } = await loaded();
    expect(ws.hasUnsent).toBe(false);
    ws.chatDrafts().set("", "Written for the whole project");
    ws.reveal("landing/hero");
    expect(ws.hasUnsent).toBe(true);
    ws.reveal("landing/hero");
    const other = (await loaded()).ws;
    other.commentText = "Beside the element";
    expect(other.hasUnsent).toBe(true);
  });

  it("saves nothing over a layout it could not read again", async () => {
    const api = fakeApi();
    const { ws } = await loaded({ api });
    vi.mocked(api.frames).mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    await ws.project.load();
    expect(await ws.toggleWidth(390)).toBe(false);
    expect(api.setLayout).not.toHaveBeenCalled();
  });

  it("reads the layout again before a save that follows a failed read", async () => {
    const api = fakeApi();
    const { ws } = await loaded({ api });
    vi.mocked(api.layout).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(layoutFile({ widths: [768, 1440] }));
    await ws.project.load();
    expect(await ws.toggleWidth(1440)).toBe(true);
    expect(vi.mocked(api.setLayout).mock.calls.map(([layout]) => layout.widths)).toEqual([[768]]);
  });

  it("has the browser ask before the tab closes on a written text, and only then", async () => {
    const { ws } = await loaded();
    const asks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    const stop = ws.start();
    expect(asks()).toBe(false);
    ws.pendingContext = { pageUrl: null, target: picked.target, activeVariants: {}, viewportWidth: 390, surface: null };
    expect(asks()).toBe(false);
    ws.commentText = "Beside the element";
    expect(asks()).toBe(true);
    ws.commentText = "";
    ws.chatDrafts().set("", "For the agent");
    expect(asks()).toBe(true);
    stop();
    expect(asks()).toBe(false);
  });

  it("offers an update instead of taking it while something is unsent", async () => {
    let served: () => void = () => undefined;
    const check = vi.fn(async (unsent: () => boolean) => {
      await new Promise<void>((resolve) => { served = resolve; });
      return unsent();
    });
    const { ws } = workspace({ update: { check, reload: () => undefined } });
    ws.socket = "open";
    const checked = ws.checkForUpdate();
    // Written while the new build was being asked for.
    ws.commentText = "Beside the element";
    served();
    await checked;
    expect(ws.updateReady).toBe(true);
  });

  it("says why a layout change did not save", async () => {
    const { ws } = await loaded({ api: fakeApi({ setLayout: vi.fn(async () => { throw new Error("The layout file is read-only."); }) }) });
    await expect(ws.hide("landing/hero")).resolves.toBe(false);
    expect(ws.notice).toEqual({ text: "The layout file is read-only.", tone: "danger" });
    expect(ws.layout.tiles).toHaveLength(3);
  });

  it("copies a screenshot of the tile at its width and variants", async () => {
    const { ws, api, copyImage } = await loaded();
    await ws.copyScreenshot({ ...specOf(ws, "landing/hero@1440"), variants: { cta: "ghost" } });
    expect(api.screenshot).toHaveBeenCalledWith({ id: "landing/hero", widths: [1440], variants: { cta: "ghost" } });
    expect(copyImage).toHaveBeenCalledTimes(1);
    expect(copyImage.mock.calls[0]?.[0].type).toBe("image/png");
    expect(ws.notice?.tone).toBe("info");
  });

  it("copies the whole window of a place with the plugin's note, although no element is picked", async () => {
    const { ws, api, copyImage } = await loaded({ api: fakeApi({ places: vi.fn(async () => pebble()) }) });
    const spec = specOf(ws, "place:pebble/post/tern@1200~light");
    const { getByRole } = render(Tile, { ws, box: ws.tile(spec.id)!, origin: "http://localhost:5173", live: false });
    getByRole("button", { name: "Copy a screenshot" }).click();
    await vi.waitFor(() => expect(copyImage).toHaveBeenCalledTimes(1));
    expect(api.screenshot).toHaveBeenCalledWith({ id: "place:pebble/post/tern", theme: "light", size: "whole", asset: "card", note: true });
    expect(ws.pendingContext).toBeNull();
    expect(ws.notice).toEqual({ text: "Tern · Pebble Post, light, copied as a picture.", tone: "info" });
  });

  it("explains when no screenshot can be made", async () => {
    const api = fakeApi({ screenshot: vi.fn(async () => ({ shots: [], unavailableReason: "No browser is installed. Run npx playwright install chromium." })) });
    const { ws, copyImage } = await loaded({ api });
    await ws.copyScreenshot(specOf(ws, "landing/hero@390"));
    expect(copyImage).not.toHaveBeenCalled();
    expect(ws.notice).toEqual({ text: "No browser is installed. Run npx playwright install chromium.", tone: "danger" });
  });

  it("shows an error state when the daemon cannot be read at all", async () => {
    const { ws } = workspace({ api: fakeApi({ info: vi.fn(async () => { throw new Error("The Designplane daemon did not answer."); }) }) });
    await ws.project.load();
    expect(ws.project.status).toBe("error");
    expect(ws.project.error).toBe("The Designplane daemon did not answer.");
  });

  it("applies socket events and ignores ones that are not Designplane's", async () => {
    const { ws } = await loaded();
    expect(ws.project.receive({ type: "frames.changed", frames: [frame("landing/hero"), frame("landing/pricing")] })).toBe(true);
    expect(ws.project.frames).toHaveLength(2);
    expect(ws.project.receive({ type: "thread.deleted", threadId: "thread-1" })).toBe(false);
    expect(ws.project.receive({ type: "frames.changed", frames: [{ id: "bad" }] })).toBe(false);
    expect(ws.project.frames).toHaveLength(2);
  });

  it("marks the frames a running thread is anchored to", () => {
    const anchored = thread("thread-run", { anchor: { pageUrl: null, target: null, activeVariants: {}, viewportWidth: 390, surface: { frameId: "landing/hero" } } });
    const turn = { threadId: "thread-run", turnId: "turn-000001", status: "running" as const, draftText: "", tools: [], approval: null, startedAt: "2026-01-01T00:00:00.000Z" };
    const { ws } = workspace({ client: fakeClient({ threads: [anchored, thread("thread-idle")], turns: new Map([["thread-run", turn]]) }) });
    ws.threads.follow();
    expect(ws.threads.working.map(({ id }) => id)).toEqual(["thread-run"]);
    expect([...ws.threads.workingFrames]).toEqual(["landing/hero"]);
  });

  it("remembers the panel width within its limits", () => {
    const stored = new Map<string, string>([[PANEL_WIDTH_KEY, "520"]]);
    const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) };
    const { ws } = workspace({ storage });
    expect(ws.panelWidth).toBe(520);
    ws.setPanelWidth(5000);
    expect(ws.panelWidth).toBe(640);
    expect(stored.get(PANEL_WIDTH_KEY)).toBe("640");
    expect(clampPanelWidth(10)).toBe(320);
    expect(clampPanelWidth(Number.NaN)).toBe(380);
  });
});

describe("a tile's page", () => {
  async function shown(id = "landing/hero@390") {
    const { ws } = await loaded();
    const box = ws.tile(id)!;
    render(Tile, { ws, box, origin: "http://localhost:5173", live: true });
    const frame = document.querySelector("iframe")!;
    const nonce = new URLSearchParams(new URL(frame.src).hash.slice(1)).get("dp")!;
    const say = (body: object) => window.dispatchEvent(new MessageEvent("message", {
      data: { dp: 1, nonce, ...body }, origin: "http://localhost:5173", source: frame.contentWindow,
    }));
    return { ws, frame, say, id };
  }

  it("does not open full width by itself, only when the owner uses it", async () => {
    const { ws, say, id } = await shown();
    say({ type: "location", path: "/login" });
    expect(ws.fullVisit).toBeNull();
    ws.useTile(id);
    say({ type: "location", path: "/login" });
    expect(ws.fullVisit).not.toBeNull();
  });

  it("loads once more by itself when it never connected, and then says so", async () => {
    vi.useFakeTimers();
    try {
      const { ws, id } = await shown();
      const src = () => document.querySelector("iframe")!.src;
      const first = src();
      await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS);
      const second = src();
      expect(second).not.toBe(first);
      expect(ws.tiles.runtime(id).status).toBe("loading");
      await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS * 3);
      expect(src()).toBe(second);
      expect(ws.tiles.runtime(id).status).toBe("disconnected");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["answered before", "is being used"])("is not loaded again by itself when it %s", async (why) => {
    vi.useFakeTimers();
    try {
      const { ws, id, frame, say } = await shown();
      if (why === "is being used") frame.focus();
      else say({ type: "ready", slots: [], documentHeight: 800, title: "Hero" });
      frame.dispatchEvent(new Event("load"));
      // The page went on to one that knows nothing of the canvas, such as a sign-in.
      frame.dispatchEvent(new Event("load"));
      await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS);
      expect(ws.tiles.runtime(id).status).toBe("disconnected");
      expect(document.querySelector("iframe")).toBe(frame);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cannot replace the canvas", async () => {
    const { frame } = await shown();
    const allowed = frame.getAttribute("sandbox")?.split(" ") ?? [];
    expect(allowed).toContain("allow-scripts");
    expect(allowed).toContain("allow-same-origin");
    expect(allowed.filter((each) => each.startsWith("allow-top-navigation"))).toEqual([]);
  });
});

describe("variants beside the live page", () => {
  it("records a winner on the design, not on the live page", async () => {
    const { ws } = await loaded({ api: fakeApi({ layout: vi.fn(async () => layoutFile({ screens: [{ name: "landing", path: "/", frames: ["landing/hero"] }] })) }) });
    ws.tiles.update("landing/hero@1440", "landing/hero", { status: "ready", slots: [slot("cta", ["a", "b"])], documentHeight: 800, title: "Hero", error: null });
    ws.setPageView("landing", "both");
    const plan = ws.plan[0]!.frames[0]!;
    expect(plan.rows[0]!.at(-1)!.frameId).toBeNull();
    ws.askChoice(plan, "b");
    expect(ws.pendingChoice?.spec.frameId).toBe("landing/hero");
  });
});

describe("which agent gets a new message", () => {
  const home = { id: "home-1", agent: "first-agent", label: "First", directory: null, installed: true, version: "9.9.9", meetsVersionFloor: true, signedIn: true, account: null, mcpRegistered: true, error: null };
  const FIRST = { agent: "first-agent", homeId: null, model: null, permission: "edit" as const };
  const SAVED = { agent: "saved-agent", homeId: "home-2", model: null, permission: "edit" as const };
  const NONE = "No agent is set yet. Pick one in the chat and send a message to start.";

  async function commented(client: IterationClient) {
    const made = await loaded({ client });
    made.ws.threads.follow();
    made.ws.tiles.attach("landing/hero@390", bridge());
    made.ws.setPicking("comment");
    await made.ws.picked(specOf(made.ws, "landing/hero@390"), picked);
    made.ws.commentText = "Lighter";
    return made;
  }
  const askWinner = (ws: Workspace) => {
    ws.tiles.update("landing/hero@1440", "landing/hero", { status: "ready", slots: [slot("cta", ["a", "b"])], documentHeight: 800, title: "Hero", error: null });
    ws.askChoice(ws.plan[0]!.frames[0]!, "b");
  };

  it("runs a comment on the first usable agent when no default is saved, and names that agent", async () => {
    const client = fakeClient({ homes: [{ ...home, id: "home-0", agent: "saved-agent", signedIn: false }, home], defaults: { agent: null } });
    const { ws } = await commented(client);
    await ws.sendComment();
    expect(client.createThread).toHaveBeenCalledWith(expect.objectContaining({ kind: "comment", agent: FIRST, recipient: "built-in" }));
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith("thread-new", expect.objectContaining({ text: "Lighter", runAgent: true }));
    expect(ws.notice).toBeNull();
    expect(ws.threads.newMessageName).toBe("first-agent");
  });

  it("runs a winner on the first usable agent too", async () => {
    const client = fakeClient({ homes: [home], defaults: { agent: null } });
    const { ws } = await loaded({ client });
    askWinner(ws);
    await ws.confirmChoice();
    expect(client.createThread).toHaveBeenCalledWith(expect.objectContaining({ agent: FIRST }));
    expect(client.postMessage).toHaveBeenCalledWith("thread-new", expect.objectContaining({ runAgent: true }));
  });

  it("prefers the saved default", async () => {
    const client = fakeClient({ homes: [home], defaults: { agent: SAVED } });
    const { ws } = await commented(client);
    await ws.sendComment();
    expect(client.createThread).toHaveBeenCalledWith(expect.objectContaining({ agent: SAVED }));
    expect(client.postMessage).toHaveBeenCalledWith("thread-new", expect.objectContaining({ runAgent: true }));
    expect(ws.threads.newMessageName).toBe("saved-agent");
  });

  it("keeps the comment and says what to do when no agent can be used", async () => {
    const client = fakeClient({ homes: [{ ...home, signedIn: false }], defaults: { agent: null } });
    const { ws } = await commented(client);
    await ws.sendComment();
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith("thread-new", expect.objectContaining({ text: "Lighter", runAgent: false }));
    expect(ws.threadId).toBe("thread-new");
    expect(ws.notice?.text).toBe(NONE);
  });

  it("runs nothing and says nothing while an agent from outside gets the messages, also before the agents are listed", async () => {
    const client = fakeClient({ homes: [home], defaults: { agent: SAVED, recipient: "outside" }, connection: "loading" });
    const { ws } = await commented(client);
    await ws.sendComment();
    expect(client.createThread).toHaveBeenCalledWith(expect.objectContaining({ agent: null, recipient: "outside" }));
    expect(client.postMessage).toHaveBeenCalledWith("thread-new", expect.objectContaining({ runAgent: false }));
    expect(ws.notice).toBeNull();
  });

  it.each([["comment"], ["winner"]])("holds a %s until the agents are listed", async (what) => {
    let state: IterationState = { threads: [], turns: new Map(), homes: [], defaults: null, connection: "loading" };
    const listeners = new Set<(state: IterationState) => void>();
    const client = fakeClient({}, { getState: () => state, subscribe: (listener) => { listeners.add(listener); return () => void listeners.delete(listener); } });
    const { ws } = what === "comment" ? await commented(client) : await loaded({ client });
    if (what === "winner") askWinner(ws);
    const before = listeners.size;
    const sent = what === "comment" ? ws.sendComment() : ws.confirmChoice();
    await new Promise((resolve) => setTimeout(resolve));
    expect(client.createThread).not.toHaveBeenCalled();

    state = { ...state, homes: [home], defaults: { agent: null }, connection: "ready" };
    for (const listener of [...listeners]) listener(state);
    await sent;
    expect(client.createThread).toHaveBeenCalledWith(expect.objectContaining({ agent: FIRST }));
    expect(client.postMessage).toHaveBeenCalledWith("thread-new", expect.objectContaining({ runAgent: true }));
    expect(listeners.size).toBe(before);
  });
});

describe("who gets the messages", () => {
  const AGENT = { agent: "claude-code", homeId: null, model: null, permission: "edit" as const };

  it("starts no built-in agent for a choice while an agent from outside is chosen", async () => {
    const { ws, client } = await loaded({ client: fakeClient({ defaults: { agent: AGENT, recipient: "outside" } }) });
    ws.tiles.update("landing/hero@1440", "landing/hero", { status: "ready", slots: [slot("cta", ["a", "b"])], documentHeight: 800, title: "Hero", error: null });
    ws.askChoice(ws.plan[0]!.frames[0]!, "b");
    await ws.confirmChoice();
    expect(client.postMessage).toHaveBeenCalledWith("thread-new", expect.objectContaining({ runAgent: false }));
    expect(ws.notice).toBeNull();
  });

  it("knows the recipient, who listens, who has a thread and whether a message still waits", async () => {
    const setRecipient = vi.fn(async () => ({ agent: null, recipient: "outside" as const }));
    const listening = [{ name: "Codex", lastSeenAt: "2026-03-04T05:06:07.000Z" }];
    const { ws } = await loaded({ client: fakeClient({ defaults: { agent: AGENT, recipient: "outside" }, outsideAgents: listening }, { setRecipient }) });
    const stop = ws.threads.follow();
    expect(ws.threads.recipient).toBe("outside");
    expect(ws.threads.listening).toEqual(listening);
    await ws.setRecipient("outside");
    expect(setRecipient).toHaveBeenCalledWith("outside");
    const message = { id: "message-1", author: { kind: "user" as const, name: null }, text: "Look", createdAt: "2026-03-04T05:06:07.000Z", context: null, attachments: [], turnId: null };
    const unread = thread("thread-a", { claim: null, messages: [{ ...message, readAt: null }] });
    expect([ws.threads.waits(unread), ws.threads.holder(unread)]).toEqual([true, null]);
    const read = thread("thread-b", { claim: null, messages: [{ ...message, readAt: message.createdAt, readBy: "Codex", deliveryId: "delivery-1" }] });
    expect([ws.threads.waits(read), ws.threads.holder(read)]).toEqual([false, { side: "outside", name: "Codex", busy: false }]);
    stop();
  });
});
