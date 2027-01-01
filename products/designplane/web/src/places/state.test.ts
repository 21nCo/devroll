import type { IterationClient } from "@devroll/iteration/client";
import { describe, expect, it, vi } from "vitest";
import { createApi } from "../lib/api";
import type { EventStream } from "../lib/events";
import { viewStorage } from "../lib/view";
import { Workspace } from "../state/workspace.svelte";
import { pebble } from "./test-support";

const events = {} as EventStream;
const client = {} as IterationClient;
const api = createApi({ key: "key" });

describe("the project-wide colour of places", () => {
  it("uses the saved view on every brand and updates it with the daemon's view storage", () => {
    const keep = vi.fn();
    const ws = new Workspace({ api, events, client, storage: viewStorage({ placeTheme: "dark" }, keep) });
    ws.project.apply({ type: "places.changed", places: pebble() });
    const themes = () => ws.pages.filter(({ brand }) => brand).map(({ frames }) =>
      frames.flatMap(({ rows }) => rows.flat().filter(({ place }) => place).map(({ variantLabel }) => variantLabel)));
    expect(themes()).toEqual([["Dark", "Dark", "Dark"], ["Dark", "Dark"]]);
    ws.setPlaceTheme("both");
    expect(keep).toHaveBeenCalledWith({ placeTheme: "both" });
    expect(themes()).toEqual([["Light", "Light", "Dark", "Dark", "Light", "Dark"], ["Light", "Light", "Dark", "Dark"]]);
  });
});
