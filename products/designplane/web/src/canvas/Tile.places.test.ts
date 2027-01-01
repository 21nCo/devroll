import { PLUGIN_ICONS } from "@designplane/core";
import type { IterationClient } from "@devroll/iteration/client";
import { render } from "@testing-library/svelte";
import { expect, it } from "vitest";
import { createApi } from "../lib/api";
import type { EventStream } from "../lib/events";
import { pebble } from "../places/test-support";
import { Workspace } from "../state/workspace.svelte";
import { ICONS, PLACE_ICONS } from "../ui/icons";
import Tile from "./Tile.svelte";

it("maps only the permitted place icons to drawings", () => {
  expect(Object.keys(PLACE_ICONS).sort()).toEqual([...PLUGIN_ICONS].sort());
  for (const name of PLUGIN_ICONS) expect(ICONS[PLACE_ICONS[name]]).toMatch(/^[mM]/);
});

it("renders a place title as text with its chosen icon, and can show the title alone", async () => {
  const ws = new Workspace({ api: createApi({ key: "key" }), events: {} as EventStream, client: {} as IterationClient });
  const info = pebble((plugin) => { plugin.places[0]!.title = "Pebble <em>Post</em>"; });
  ws.project.apply({ type: "places.changed", places: info });
  const box = ws.tile("place:pebble/post/tern@1200~light")!;
  const { container, getByText, rerender } = render(Tile, { ws, box, origin: "http://localhost:5173", live: false });
  expect(getByText("Pebble <em>Post</em>")).toBeTruthy();
  expect(container.querySelector("em")).toBeNull();
  expect(container.querySelector(".place-icon path")?.getAttribute("d")).toBe(ICONS[PLACE_ICONS.post]);
  await rerender({ box: { ...box, spec: { ...box.spec, place: { ...box.spec.place!, icon: undefined } } } });
  expect(container.querySelector(".place-icon")).toBeNull();
});
