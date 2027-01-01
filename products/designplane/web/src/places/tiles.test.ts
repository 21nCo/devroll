import { designplaneEndpoints, type DesignplaneEvent, type PlacesInfo } from "@designplane/core";
import type { IterationClient } from "@devroll/iteration/client";
import { render } from "@testing-library/svelte";
import { tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import { frame, layoutFile } from "../canvas/fixtures";
import { HANDSHAKE_TIMEOUT_MS } from "../canvas/tile-machine";
import Tile from "../canvas/Tile.svelte";
import ToolDock from "../canvas/ToolDock.svelte";
import { createApi } from "../lib/api";
import type { EventStream } from "../lib/events";
import { Workspace } from "../state/workspace.svelte";
import { pebble } from "./test-support";
import { NO_PLACES } from "./tiles";

const ORIGIN = "http://localhost:5173";
const POST = "place:pebble/post/tern@1200~light";

/** A workspace whose daemon answers `/places` with `places`: a list, a refusal, or nothing at all. */
async function open(places: PlacesInfo | { status: number } | "never" = pebble()) {
  const info = { schemaVersion: 1, name: "shop", root: "/projects/shop", framesDirectory: "src/design", devServerOrigin: ORIGIN, frameworks: ["svelte"], version: "0.0.1" };
  const answers: Record<string, unknown> = {
    [designplaneEndpoints.info.path]: { project: info },
    [designplaneEndpoints.listFrames.path]: { frames: [frame("shop/hero"), frame("shop/nav")] },
    [designplaneEndpoints.getLayout.path]: { layout: layoutFile({ widths: [390] }) },
    [designplaneEndpoints.check.path]: { result: { ok: true, problems: [] } },
  };
  const api = createApi({
    key: "key",
    fetch: (async (path: string) => {
      if (path !== designplaneEndpoints.getPlaces.path) return Response.json(answers[path]);
      if (places === "never") return new Promise<Response>(() => undefined);
      return "status" in places ? Response.json({ error: { code: "no", message: "The places could not be read." } }, { status: places.status }) : Response.json({ places });
    }) as typeof fetch,
  });
  const events: EventStream = { status: "closed", subscribe: () => () => undefined, onStatus: () => () => undefined, onReconnect: () => () => undefined, start: () => undefined, close: () => undefined };
  const client = { getState: () => ({ threads: [], turns: new Map(), homes: [], defaults: null, connection: "ready" }), subscribe: () => () => undefined } as unknown as IterationClient;
  const ws = new Workspace({ api, events, client, storage: null });
  await ws.project.load();
  if (places !== "never") await vi.waitFor(() => expect(ws.project.places !== NO_PLACES || "status" in places).toBe(true));
  return { ws, say: (next: PlacesInfo) => ws.project.apply({ type: "places.changed", places: next } satisfies DesignplaneEvent) };
}

const tilesOf = (ws: Workspace) => ws.layout.tiles.filter(({ spec }) => spec.kind === "place").map(({ spec }) => spec.id);
const ordinary = (ws: Workspace) => JSON.stringify(ws.pages.filter(({ id }) => !id.startsWith("brand:")));

/** Shows one tile of a place and speaks as its page. */
async function shown(id = POST) {
  const { ws, say } = await open();
  const props = () => ({ ws, box: ws.tile(id)!, origin: ORIGIN, live: true });
  const { rerender } = render(Tile, props());
  const iframe = () => document.querySelector("iframe")!;
  const nonce = () => new URLSearchParams(new URL(iframe().src).hash.slice(1)).get("dp")!;
  const page = (body: object) => {
    window.dispatchEvent(new MessageEvent("message", { data: { dp: 1, nonce: nonce(), ...body }, origin: ORIGIN, source: iframe().contentWindow }));
    return tick();
  };
  return { ws, iframe, page, change: async (next: PlacesInfo) => { say(next); await rerender(props()); } };
}

describe("the tiles of places", () => {
  it("stands beside the frames without changing them, and in no whole screen", async () => {
    const { ws, say } = await open();
    const { ws: bare } = await open(NO_PLACES);
    expect(tilesOf(ws)).toHaveLength(5);
    expect(ordinary(ws)).toBe(ordinary(bare));
    expect(ws.pages.flatMap(({ frames }) => frames).filter(({ screen }) => screen).flatMap(({ rows }) => rows.flat()).map(({ urlPath }) => urlPath)).toEqual(["/__designplane/screen/shop"]);
    say(NO_PLACES);
    expect(JSON.stringify(ws.pages)).toBe(JSON.stringify(bare.pages));
    expect(JSON.stringify(ws.layout)).toBe(JSON.stringify(bare.layout));
  });

  it("never lets the frames wait for the places, and says what is wrong", async () => {
    const { ws: waiting } = await open("never");
    expect(waiting.project.status).toBe("ready");
    expect(waiting.layout.tiles.length).toBeGreaterThan(0);
    const { ws: older } = await open({ status: 404 });
    expect(older.project.places).toEqual(NO_PLACES);
    const { ws: broken } = await open({ status: 500 });
    await vi.waitFor(() => expect(broken.project.places.problems).toEqual([{ plugin: null, message: "The places could not be read." }]));
    expect([broken.project.status, broken.project.error]).toEqual(["ready", null]);
  });
});

describe("a tile of a place", () => {
  it("loads its page anew for a new copy of the plugin or a changed brand, and for nothing else", async () => {
    const { iframe, change } = await shown();
    const first = iframe();
    expect(first.src).toContain("/__designplane/place/pebble/post?brand=tern&asset=card&theme=light&size=whole&");
    await change(pebble());
    expect(iframe()).toBe(first);
    const other = pebble();
    other.brands[1]!.revision = "wren-2";
    await change(other);
    expect(iframe()).toBe(first);
    const brand = pebble();
    brand.brands[0]!.revision = "tern-2";
    await change(brand);
    const second = iframe();
    expect(second).not.toBe(first);
    const copy = pebble();
    copy.brands[0]!.revision = "tern-2";
    copy.plugins[0]!.revision = "copy-2";
    await change(copy);
    expect(iframe()).not.toBe(second);
  });

  it("names the plugin when its page does not answer", async () => {
    const { ws } = await open();
    vi.useFakeTimers();
    try {
      render(Tile, { ws, box: ws.tile(POST)!, origin: ORIGIN, live: true });
      await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS * 2 + 10);
      expect(document.querySelector(".banner")?.textContent).toContain("This place of Pebble did not answer.");
      expect(document.body.textContent).not.toContain("SvelteKit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("can be picked in, and has no full width and no way out", async () => {
    const { ws, iframe, page } = await shown();
    const sent = vi.spyOn(ws.tiles, "send");
    await page({ type: "ready", slots: [], documentHeight: 760, title: "" });
    expect(iframe().classList.contains("inert")).toBe(false);
    ws.setCommentMode(true);
    await tick();
    expect(iframe().classList.contains("inert")).toBe(false);
    expect(sent.mock.calls.at(-1)?.[1].type).toBe("pick-start");
    ws.setCommentMode(false);

    await page({ type: "press" });
    expect(ws.activeTileId).toBe(POST);
    // The chat is about the asset the place shows.
    expect(ws.chatPlace).toBe("asset:pebble/card/tern");
    ws.openFullWidth();
    await page({ type: "shortcut", action: "full-width" });
    await page({ type: "location", path: "/" });
    await page({ type: "link", path: "/" });
    expect(ws.fullVisit).toBeNull();
  });
});

it("lists what is wrong with a plugin beside what the check found", async () => {
  // jsdom has none; the list measures itself with it.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const { ws } = await open({ ...pebble(), plugins: [], problems: [{ plugin: "pebble", message: "Its copy is not there any more. Add it again." }] });
  const { getByRole, findByRole } = render(ToolDock, { ws, hasPages: true });
  (await findByRole("button", { name: "1 to fix" })).click();
  await tick();
  expect(getByRole("region", { name: "What the check found" }).textContent).toMatch(/Plugin pebble\s*Its copy is not there any more/);
});
