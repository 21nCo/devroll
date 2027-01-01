import type { IterationClient } from "@devroll/iteration/client";
import type { ProjectInfo } from "@designplane/core";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApi } from "../lib/api";
import type { EventStream } from "../lib/events";
import { Workspace } from "../state/workspace.svelte";
import ExportMenu from "./ExportMenu.svelte";
import { pebble } from "./test-support";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"/>';
const saved: { name: string; blob: Blob }[] = [];
let missing: string | null;

beforeEach(() => {
  saved.length = 0;
  missing = null;
  const blobs = new Map<string, Blob>();
  vi.stubGlobal("fetch", vi.fn(async (address: string) => (missing !== null && address.includes(missing)
    ? new Response('<p class="problem">The picture is not there.</p>', { status: 500 })
    : new Response(`<img src="data:image/svg+xml;base64,${btoa(SVG)}" alt="">`))));
  // jsdom draws nothing: the browser tests open what is really drawn.
  Object.assign(URL, { createObjectURL: (blob: Blob) => { blobs.set(`blob:${blobs.size}`, blob); return `blob:${blobs.size - 1}`; }, revokeObjectURL: () => undefined });
  Object.assign(HTMLImageElement.prototype, { decode: () => Promise.resolve() });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ fillRect: () => undefined, drawImage: () => undefined } as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, done, type) { done(new Blob([`${this.width} × ${this.height}`], { type: type! })); });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push({ name: this.download, blob: blobs.get(this.href)! }); });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function workspace(origin: string | null = "http://127.0.0.1:5173") {
  const client = { getState: () => ({ defaults: {}, threads: [] }), subscribe: () => () => undefined };
  const ws = new Workspace({ api: createApi({ key: "key" }), events: {} as EventStream, client: client as unknown as IterationClient });
  ws.project.apply({ type: "places.changed", places: pebble() });
  ws.project.info = { devServerOrigin: origin } as ProjectInfo;
  return ws;
}
const open = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const entries = async () => (await screen.findAllByRole("menuitem")).map((item) => item.textContent!.replace(/\s+/g, " ").trim());

it("lists the files of one asset with size and note, and saves the one that is chosen", async () => {
  render(ExportMenu, { ws: workspace(), brand: "tern", asset: "badge" });
  await open("Export the Badge");
  expect(await entries()).toEqual([
    "badge-light.icoOld browsers32 × 32", "badge-light.png48 × 48", "badge-dark.icoOld browsers32 × 32", "badge-dark.png48 × 48", "All 4 files.zip",
  ]);
  await fireEvent.click(screen.getByRole("menuitem", { name: /badge-dark\.png/ }));
  await waitFor(() => expect(saved.map(({ name }) => name)).toEqual(["tern-badge-badge-dark.png"]));
  expect(saved[0]!.blob.type).toBe("image/png");
  expect(await saved[0]!.blob.text()).toBe("48 × 48");
});

it("saves every file of a brand as one zip, no more and no fewer", async () => {
  render(ExportMenu, { ws: workspace(), brand: "tern" });
  await open("Export every asset of Tern");
  expect(await entries()).toEqual(["All 12 files of 4 assets.zip"]);
  await fireEvent.click(screen.getByRole("menuitem"));
  await waitFor(() => expect(saved.map(({ name }) => name)).toEqual(["tern.zip"]));
  expect(Object.keys(unzipSync(new Uint8Array(await saved[0]!.blob.arrayBuffer())))).toEqual([
    ...["light", "dark"].flatMap((theme) => ["png", "jpg", "svg"].map((type) => `tern/card/card-${theme}.${type}`)), "tern/code-card/code-card.png",
    ...["light", "dark"].flatMap((theme) => ["ico", "png"].map((type) => `tern/badge/badge-${theme}.${type}`)), "tern/sign/sign.png",
  ]);
});

it("says which file cannot be read, saves nothing, and can be used again", async () => {
  const ws = workspace();
  render(ExportMenu, { ws, brand: "tern" });
  missing = "/sign?";
  await open("Export every asset of Tern");
  await fireEvent.click(await screen.findByRole("menuitem"));
  await waitFor(() => expect(ws.notice).toEqual({ tone: "danger", text: "tern/sign/sign.png could not be made, so nothing was saved. The picture is not there." }));
  expect(saved).toEqual([]);
  missing = null;
  await open("Export every asset of Tern");
  await fireEvent.click(await screen.findByRole("menuitem"));
  await waitFor(() => expect(saved).toHaveLength(1));
});

it("is not there without a file to export", () => {
  render(ExportMenu, { ws: workspace(), brand: "wren", asset: "badge" });
  render(ExportMenu, { ws: workspace(null), brand: "tern" });
  expect(screen.queryByRole("button")).toBeNull();
});
