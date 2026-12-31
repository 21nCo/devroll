import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { iterbar } from "./index.js";

let root: string;
let server: ViteDevServer;
/** Iterbar's client module as the dev server makes it, as a script: its imports removed, `hot` for `import.meta.hot`. */
let client: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "iterbar-designplane-tile-"));
  server = await createServer({ root, configFile: false, logLevel: "silent", server: { middlewareMode: true, ws: false }, plugins: [iterbar()] });
  const loaded = await server.environments.client.pluginContainer.load("\0iterbar:client");
  client = (typeof loaded === "string" ? loaded : loaded!.code).replace(/^import .*$/gm, "").replaceAll("import.meta.hot", "hot");
});

afterAll(async () => {
  await server?.close();
  await rm(root, { recursive: true, force: true });
});

/** Runs the client module on a page at `search` and `hash`, framed or not; resolves to whether the bar was mounted. */
async function mountsBar(page: { framed: boolean; search?: string; hash?: string }): Promise<boolean> {
  const mountIterbarBar = vi.fn(() => ({}));
  const window: Record<string, unknown> = { addEventListener: () => undefined };
  window.parent = page.framed ? { addEventListener: () => undefined } : window;
  runInContext(`{${client}}`, createContext({
    window,
    document: {},
    location: { pathname: "/", search: page.search ?? "", hash: page.hash ?? "" },
    console: { warn: () => undefined },
    fetch: () => Promise.reject(new Error("no dev server in this test")),
    hot: undefined,
    mountIterbarBar,
  }));
  // The bar is mounted once the config request has settled.
  await new Promise((done) => setTimeout(done, 20));
  return mountIterbarBar.mock.calls.length > 0;
}

describe("the bar inside a Designplane tile", () => {
  it("is not mounted on a framed page the canvas marked as a tile", async () => {
    expect(await mountsBar({ framed: true, search: "?designplane=1" })).toBe(false);
    expect(await mountsBar({ framed: true, search: "?iterbar=hero:a&designplane=1" })).toBe(false);
    expect(await mountsBar({ framed: true, hash: "#dp=nonce&parent=http%3A%2F%2F127.0.0.1%3A4100" })).toBe(false);
  });

  it("is mounted on the same page opened on its own", async () => {
    expect(await mountsBar({ framed: false, search: "?designplane=1", hash: "#dp=nonce&parent=http%3A%2F%2F127.0.0.1%3A4100" })).toBe(true);
  });

  it("is mounted on a page another site frames, and on a page whose parameters only look alike", async () => {
    expect(await mountsBar({ framed: true })).toBe(true);
    expect(await mountsBar({ framed: true, search: "?designplane=10", hash: "#updp=1" })).toBe(true);
    expect(await mountsBar({ framed: true, search: "?notdesignplane=1" })).toBe(true);
  });
});
