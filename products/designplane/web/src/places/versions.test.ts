import type { IterationClient } from "@devroll/iteration/client";
import { readAssetUrl, readPlaceUrl, type ProjectInfo } from "@designplane/core";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import Tile from "../canvas/Tile.svelte";
import { createApi } from "../lib/api";
import type { EventStream } from "../lib/events";
import ChoiceDialog from "../shell/ChoiceDialog.svelte";
import { Workspace } from "../state/workspace.svelte";
import { pebble } from "./test-support";
import VersionMenu from "./VersionMenu.svelte";
import Viewer from "./Viewer.svelte";
import { shownVersion, versionsToAsk } from "./versions";

const VERSIONS = { Blue: "brand/blue.svg", Red: { light: "brand/red.svg", dark: "brand/red-dark.svg" } };
function versioned() {
  const info = pebble();
  info.brands[0]!.brand.assets["card"] = { versions: VERSIONS };
  return info;
}

function workspace(agent: { agent: string; homeId: null } | null = { agent: "stand-in", homeId: null }) {
  const thread = { id: "one", kind: "choose_variant", status: "open", anchor: null, messages: [], updatedAt: "" };
  const client = {
    getState: () => ({ defaults: { agent, recipient: "built-in" }, threads: [] }), subscribe: () => () => undefined,
    createThread: vi.fn(async () => thread), postMessage: vi.fn(async () => thread),
  };
  const ws = new Workspace({ api: createApi({ key: "key" }), events: {} as EventStream, client: client as unknown as IterationClient });
  ws.project.info = { agentChat: true } as ProjectInfo;
  ws.project.apply({ type: "places.changed", places: versioned() });
  return { ws, client };
}
const tiles = (ws: Workspace) => ws.pages.flatMap(({ frames }) => frames.flatMap(({ rows }) => rows.flat()));

describe("the version that is looked at", () => {
  const { brand } = versioned().brands[0]!;
  it("is the chosen one while the asset has it, else the first, and none for one file", () => {
    expect(shownVersion(brand, "card", {})).toBe("Blue");
    expect(shownVersion(brand, "card", { tern: { card: "Red" } })).toBe("Red");
    expect(shownVersion(brand, "card", { tern: { card: "Gone" }, wren: { card: "Red" } })).toBe("Blue");
    expect(shownVersion(brand, "sign", { tern: { sign: "Red" } })).toBeNull();
    expect(versionsToAsk(brand, ["card", "badge"], { tern: { card: "Red" } })).toEqual({ card: "Red" });
    expect(versionsToAsk(brand, ["badge"], { tern: { card: "Red" } })).toEqual({});
  });

  it("is shown in every place of its brand that has the asset, and on the board, and in no other brand", () => {
    const { ws } = workspace();
    const before = tiles(ws).map(({ urlPath }) => urlPath);
    ws.showVersion("tern", "card", "Red");
    let changed = 0;
    tiles(ws).forEach((tile, index) => {
      const place = ws.project.places.plugins[0]!.plugin.places.find(({ id }) => tile.sourceId === `place:pebble/${id}/tern`);
      const has = place?.shows.includes("card") || tile.sourceId === "asset:pebble/card/tern";
      const address = (readPlaceUrl(tile.urlPath) ?? readAssetUrl(tile.urlPath))!.address!;
      expect(address.versions, tile.id).toEqual(has ? { card: "Red" } : undefined);
      if (has) changed += 1;
      else expect(tile.urlPath).toBe(before[index]);
    });
    expect(changed).toBeGreaterThan(2);
  });

  it("stands for light and dark on the board as its files do", () => {
    const { ws } = workspace();
    ws.setPlaceTheme("both");
    const board = () => tiles(ws).filter(({ sourceId }) => sourceId === "asset:pebble/card/tern").length;
    expect(board()).toBe(1);
    ws.showVersion("tern", "card", "Red");
    expect(board()).toBe(2);
  });
});

describe("the menu of versions", () => {
  it("is there only for an asset with several, and changes the version", async () => {
    const { ws } = workspace();
    const { unmount } = render(VersionMenu, { ws, brand: "tern", type: "sign", plugin: "pebble" });
    expect(screen.queryByRole("button")).toBeNull();
    unmount();
    render(VersionMenu, { ws, brand: "tern", type: "card", plugin: "pebble" });
    await fireEvent.click(screen.getByRole("button", { name: "Version of the Card: Blue" }));
    await waitFor(() => expect(screen.getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual(["Blue", "Red", "Pick Blue as the winner"]));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Red" }));
    await waitFor(() => expect(ws.versionChoice).toEqual({ tern: { card: "Red" } }));
  });

  it.each(["viewer", "board"])("uses the picture's plugin in the %s menu and winner", async (surface) => {
    const { ws, client } = workspace();
    const info = versioned();
    info.plugins.push(pebble((plugin) => {
      plugin.name = "dune";
      Object.assign(plugin.assets[0]!, { title: "Dune Card", width: 320, height: 160 });
    }).plugins[0]!);
    ws.project.apply({ type: "places.changed", places: info });
    if (surface === "viewer") {
      ws.openViewer("tern", "card", "dune");
      render(Viewer, { ws, at: ws.viewer! });
    } else {
      const box = ws.layout.tiles.find(({ spec }) => spec.sourceId === "asset:dune/card/tern")!;
      render(Tile, { ws, box, origin: "http://localhost:5173", live: false });
    }
    await fireEvent.click(screen.getByRole("button", { name: "Version of the Dune Card: Blue" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: "Pick Blue as the winner" }));
    await waitFor(() => expect(ws.pendingChoice?.spec.sourceId).toBe("asset:dune/card/tern"));
    await ws.confirmChoice();
    expect(client.postMessage).toHaveBeenCalledWith("one", expect.objectContaining({ text: expect.stringContaining("Dune Card of Tern, exactly 320 × 160") }));
  });
});

describe("the winner", () => {
  it("is asked for first, and sent once with file, size and entry", async () => {
    const { ws, client } = workspace();
    ws.showVersion("tern", "card", "Red");
    ws.askVersion("tern", "card", "pebble");
    render(ChoiceDialog, { ws });
    const message = 'Keep the version "Red" of the Card of Tern, exactly 1200 × 630: brand/red.svg and brand/red-dark.svg. '
      + 'In src/design/assets.json, in the entry of the brand "tern", set "assets" → "card" to {"light":"brand/red.svg","dark":"brand/red-dark.svg"}, and remove the other versions: Blue.';
    expect(await screen.findByText(message)).toBeTruthy();
    expect(client.createThread).not.toHaveBeenCalled();
    await ws.confirmChoice();
    await ws.confirmChoice();
    expect(client.createThread).toHaveBeenCalledOnce();
    expect(client.postMessage).toHaveBeenCalledOnce();
    expect(client.postMessage).toHaveBeenCalledWith("one", expect.objectContaining({ text: message, runAgent: true }));
  });

  it("is not sent when the versions changed while the question was open", async () => {
    const { ws, client } = workspace();
    ws.askVersion("tern", "card", "pebble");
    ws.project.apply({ type: "places.changed", places: pebble() });
    await ws.confirmChoice();
    expect(client.createThread).not.toHaveBeenCalled();
    expect(ws.notice?.text).toContain("changed meanwhile");
  });

  it.each(["picture path", "plugin definition"])("asks again when the %s changes with the same version names", async (change) => {
    const { ws, client } = workspace();
    ws.askVersion("tern", "card", "pebble");
    const updated = versioned();
    if (change === "picture path") updated.brands[0]!.brand.assets.card = { versions: { ...VERSIONS, Blue: "brand/new-blue.svg" } };
    else updated.plugins[0]!.plugin.assets[0]!.width = 1024;
    ws.project.apply({ type: "places.changed", places: updated });
    await ws.confirmChoice();
    expect(client.createThread).not.toHaveBeenCalled();
    expect(ws.notice?.text).toContain("pick the winner again");
    ws.askVersion("tern", "card", "pebble");
    await ws.confirmChoice();
    const detail = change === "picture path" ? "brand/new-blue.svg" : "1024 × 630";
    expect(client.postMessage).toHaveBeenCalledWith("one", expect.objectContaining({ text: expect.stringContaining(detail) }));
  });

  it("keeps the message and says so when no agent is chosen", async () => {
    const { ws, client } = workspace(null);
    ws.askVersion("tern", "card", "pebble");
    await ws.confirmChoice();
    expect(client.postMessage).toHaveBeenCalledWith("one", expect.objectContaining({ runAgent: false }));
    expect(ws.notice?.text).toContain("No agent is set yet");
  });
});
