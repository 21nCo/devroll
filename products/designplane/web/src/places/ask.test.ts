import type { IterationClient } from "@devroll/iteration/client";
import type { ProjectInfo } from "@designplane/core";
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import { createApi } from "../lib/api";
import type { EventStream } from "../lib/events";
import ChatHost from "../panel/ChatHost.svelte";
import { Workspace } from "../state/workspace.svelte";
import { ASSET_STARTERS, askMessage, assetOfSource, missingAssets } from "./ask";
import MissingMenu from "./MissingMenu.svelte";
import { pebble } from "./test-support";

const info = pebble();
const [tern, wren] = info.brands.map(({ brand }) => brand);

function workspace() {
  const client = {
    getState: () => ({ defaults: { agent: { agent: "stand-in", homeId: null }, recipient: "built-in" }, threads: [] }), subscribe: () => () => undefined,
    createThread: vi.fn(async () => ({ id: "one" })), postMessage: vi.fn(async () => ({ id: "one" })),
  };
  const ws = new Workspace({ api: createApi({ key: "key" }), events: {} as EventStream, client: client as unknown as IterationClient });
  ws.project.info = { agentChat: true } as ProjectInfo;
  ws.project.apply({ type: "places.changed", places: pebble() });
  return { ws, client };
}

describe("an asset the brand lacks", () => {
  it("asks with the plugin that lists the missing asset in its viewer", async () => {
    const { ws, client } = workspace();
    const places = pebble((plugin) => {
      for (const place of plugin.places) delete place.viewer.badge;
    });
    places.plugins.push(pebble((plugin) => {
      plugin.name = "dune";
      const badge = plugin.assets.find(({ id }) => id === "badge")!;
      Object.assign(badge, { title: "Dune Badge", width: 96, height: 96 });
    }).plugins[0]!);
    ws.project.apply({ type: "places.changed", places });
    const { getByRole, findByRole } = render(MissingMenu, { ws, brand: "wren" });
    await fireEvent.click(getByRole("button", { name: "Assets that are not made yet" }));
    await fireEvent.click(await findByRole("menuitem", { name: /Ask for the Dune Badge/ }));
    await waitFor(() => expect(client.postMessage).toHaveBeenCalledWith("one", expect.objectContaining({
      text: expect.stringContaining("Make the Dune Badge of Wren, exactly 96 × 96"),
    })));
  });

  it("is every type a place names in its viewer, but none that stands for others", () => {
    const { plugin } = info.plugins[0]!;
    const named = plugin.assets.filter(({ id, standsFor }) => !standsFor && plugin.places.some(({ viewer }) => id in viewer)).map(({ id }) => id);
    expect(named.length).toBeGreaterThan(1);
    expect(missingAssets(info, wren!).map(({ id }) => id)).toEqual(named.filter((id) => id !== "card"));
    expect(missingAssets(info, { ...wren!, assets: {} }).map(({ id }) => id)).toEqual(named);
    expect(missingAssets(info, tern!)).toEqual([]);
  });

  it("is asked for once, with the file to make, its size and the entry", async () => {
    const { ws, client } = workspace();
    const badge = missingAssets(info, wren!).find(({ id }) => id === "badge")!;
    const message = `Make the Badge of Wren, exactly ${badge.width} × ${badge.height}, as a new file brand/wren-badge.svg. `
      + 'In src/design/assets.json, in the entry of the brand "wren", set "assets" → "badge" to "brand/wren-badge.svg".';
    expect(askMessage(wren!, badge, "src/design/")).toBe(message);
    expect(askMessage({ ...wren!, assets: {} }, badge, "src/design")).toContain("src/design/wren/wren-badge.svg");
    await ws.askForAsset("wren", "badge", badge.plugin);
    expect(client.createThread).toHaveBeenCalledOnce();
    expect(client.postMessage).toHaveBeenCalledOnce();
    expect(client.postMessage).toHaveBeenCalledWith("one", expect.objectContaining({ text: message, runAgent: true }));
  });
});

describe("the chat of an asset", () => {
  it("knows the asset its place names", () => {
    expect(assetOfSource(info, "asset:pebble/card/tern")).toMatchObject({ brand: { id: "tern" }, type: { id: "card" } });
    for (const other of [null, "landing/hero", "asset:pebble/none/tern", "asset:pebble/card/none"]) expect(assetOfSource(info, other)).toBeNull();
  });

  it("opens with the asset a window of the viewer or the canvas is about", () => {
    const { ws } = workspace();
    ws.openViewer("tern", "badge");
    expect(ws.chatPlace).toBe("asset:pebble/badge/tern");
    ws.closeViewer();
    const place = ws.pages.flatMap(({ frames }) => frames.flatMap(({ rows }) => rows.flat())).find(({ kind }) => kind === "place")!;
    ws.activateTile(place.id);
    expect(ws.chatPlace).toBe(`asset:pebble/${place.place!.about}/tern`);
  });

  it("offers its own first messages, none after an earlier one, and leaves a frame the chat's", async () => {
    const chat = (chatPlace: string | null, earlierThreads: unknown[] = []) => {
      const ws = {
        agentChat: true, threadId: null, threadKind: "chat", pendingContext: null, pendingScreenshot: null, commentDraft: null, chatPlace, chatAnchor: null, earlierThreads,
        threads: { byId: () => undefined, recipient: "built-in", turns: new Map() }, project: { layout: null, places: info }, client: { sent: vi.fn() }, chatDrafts: () => new Map(),
      } as unknown as Workspace;
      const { unmount } = render(ChatHost, { ws, mode: "light" });
      const starters = (document.querySelector("devroll-chat") as unknown as { starters?: unknown }).starters;
      unmount();
      return starters;
    };
    await waitFor(() => expect(chat("asset:pebble/card/tern")).toEqual(ASSET_STARTERS));
    expect(ASSET_STARTERS.map(({ label }) => label)).toEqual(["Make the text larger", "Two more versions", "Fit every crop", "Check it on dark"]);
    expect(chat("landing/hero")).toBeUndefined();
  });
});
