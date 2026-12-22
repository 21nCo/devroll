import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { iterbar } from "./index.js";

/** Longer than the 20 ms Vite's client waits before it reloads. */
const RELOAD_WAIT_MS = 80;

type Listener = (payload: unknown) => unknown;

interface FakeBar {
  isConnected: boolean;
  devServer: unknown;
  holdReload?: () => unknown;
}

interface Hot {
  on(event: string, listener: Listener): void;
}

let root: string;
let server: ViteDevServer;
/** Vite's own browser client and Iterbar's client module, as the dev server makes them for a page under `/app/`. */
let viteClient: string;
let iterbarClient: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "iterbar-reload-hold-"));
  server = await createServer({
    root,
    base: "/app/",
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, ws: false },
    plugins: [iterbar()],
  });
  viteClient = (await server.transformRequest("/@vite/client"))!.code;
  const loaded = await server.environments.client.pluginContainer.load("\0iterbar:client");
  iterbarClient = typeof loaded === "string" ? loaded : loaded!.code;
});

afterAll(async () => {
  await server?.close();
  await rm(root, { recursive: true, force: true });
});

/** The code as a script: module syntax replaced, with `hot` standing in for `import.meta.hot`. */
function asScript(code: string): string {
  return code
    .replace(/^import .*$/gm, "")
    .replace(/^export \{.*$/gm, "")
    .replaceAll("import.meta.hot", "hot")
    .replaceAll("import.meta.url", '"http://localhost:5173/app/@vite/client"');
}

let rejections: ((reason: unknown) => void) | null = null;
const onRejection = (reason: unknown): void => rejections?.(reason);
let runnerListeners: NodeJS.UnhandledRejectionListener[] = [];

// Node reports an unhandled rejection to the process where a browser dispatches it to the window.
beforeEach(() => {
  runnerListeners = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", onRejection);
});

afterEach(() => {
  process.off("unhandledRejection", onRejection);
  for (const listener of runnerListeners) process.on("unhandledRejection", listener);
  rejections = null;
});

interface NavigateEvent {
  readonly navigationType: string;
  preventDefault(): void;
}

/**
 * The browser's side of a reload: `location.reload()` fires `navigate`, whose listeners can cancel it, and then loads
 * the new page, which `window.stop()` ends. `reload` counts the reloads that were not cancelled.
 */
function fakeBrowser(navigationApi: boolean) {
  const reload = vi.fn();
  const listeners: ((event: NavigateEvent) => void)[] = [];
  const state = { loading: false };
  const navigate = (navigationType: string): boolean => {
    let prevented = false;
    for (const listener of listeners) listener({ navigationType, preventDefault: () => (prevented = true) });
    return !prevented;
  };
  return {
    reload, state, navigate,
    stop: vi.fn(() => { state.loading = false; }),
    startReload(): void {
      if (!navigate("reload")) return;
      state.loading = true;
      reload();
    },
    navigation: navigationApi
      ? { addEventListener: (type: string, listener: (event: NavigateEvent) => void) => { if (type === "navigate") listeners.push(listener); } }
      : undefined,
  };
}

/** A page with Iterbar's client module on it. `makeHot` gives the module its `import.meta.hot`. */
async function openPage(bar: FakeBar, pathname: string, makeHot: (context: object) => Hot | undefined, navigationApi = true) {
  const browser = fakeBrowser(navigationApi);
  const warn = vi.fn();
  const pageErrors: unknown[] = [];
  const captureErrors: unknown[] = [];
  const windowListeners: { type: string; listener: (event: object) => void; capture: boolean }[] = [];
  const addEventListener = (type: string, listener: (event: object) => void, options?: { capture?: boolean }): void => {
    windowListeners.push({ type, listener, capture: options?.capture ?? false });
  };
  // The page's own error handling, there before the client module.
  addEventListener("unhandledrejection", (event) => pageErrors.push((event as { reason: unknown }).reason));
  rejections = (reason) => {
    let stopped = false;
    const event = { reason, preventDefault: () => undefined, stopImmediatePropagation: () => (stopped = true) };
    // A browser runs a target's capture listeners first.
    const ordered = [...windowListeners.filter((each) => each.capture), ...windowListeners.filter((each) => !each.capture)];
    for (const each of ordered) if (each.type === "unhandledrejection" && !stopped) each.listener(event);
  };

  const mountIterbarBar = vi.fn((options: { devServer: unknown }) => {
    bar.devServer = options.devServer;
    return bar;
  });
  const context = createContext({
    URL, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => undefined,
    console: { debug: () => undefined, info: () => undefined, error: () => undefined, warn },
    document: { querySelector: () => null, querySelectorAll: () => [] }, location: { pathname, reload: browser.startReload },
    window: { addEventListener, navigation: browser.navigation, stop: browser.stop },
    HTMLElement: class {},
    // The page adds a capture listener of its own while the client module waits for its config.
    fetch: () => {
      addEventListener("unhandledrejection", (event) => captureErrors.push((event as { reason: unknown }).reason), { capture: true });
      return Promise.reject(new Error("no dev server in this test"));
    },
    mountIterbarBar,
  });
  const hot = makeHot(context);
  Object.assign(context, { hot });
  runInContext(`{${asScript(iterbarClient)}}`, context);
  await vi.waitFor(() => expect(mountIterbarBar).toHaveBeenCalledOnce());
  await new Promise(setImmediate);
  warn.mockClear();
  return { reload: browser.reload, browser, warn, pageErrors, captureErrors, hot };
}

/** The page with Vite's real client, which gets messages from a fake WebSocket. */
async function openVitePage(bar: FakeBar, pathname = "/app/", navigationApi = true) {
  let receive: ((message: { data: string }) => void) | undefined;
  class FakeWebSocket {
    readonly OPEN = 1;
    readonly readyState = 1;
    addEventListener(type: string, listener: (message: { data: string }) => void): void {
      if (type === "message") receive = listener;
    }
    send(): void { /* The server is not there. */ }
  }
  const page = await openPage(bar, pathname, (context) => {
    Object.assign(context, { WebSocket: FakeWebSocket });
    return runInContext(`(() => {${asScript(viteClient)}\nreturn createHotContext("/@id/__x00__iterbar:client");})()`, context) as Hot;
  }, navigationApi);
  const send = (path?: string): void => receive!({ data: JSON.stringify({ type: "full-reload", path }) });
  const fullReload = async (path?: string): Promise<void> => {
    send(path);
    await new Promise((done) => setTimeout(done, RELOAD_WAIT_MS));
  };
  return { ...page, hot: page.hot!, send, fullReload };
}

function fakeBar(answer: unknown) {
  return { isConnected: true, devServer: null as unknown, holdReload: vi.fn(() => answer) };
}

describe("the client's listener on import.meta.hot", () => {
  async function listenerFor(bar: FakeBar): Promise<{ listener: Listener; warn: ReturnType<typeof vi.fn> }> {
    const on = vi.fn<Hot["on"]>();
    const { warn } = await openPage(bar, "/app/", () => ({ on }));
    expect(on).toHaveBeenCalledOnce();
    expect(on.mock.calls[0]![0]).toBe("vite:beforeFullReload");
    return { listener: on.mock.calls[0]![1], warn };
  }

  it("throws synchronously, and tells the bar, when the bar is busy", async () => {
    const bar = fakeBar(true);
    const { listener } = await listenerFor(bar);
    expect(() => listener({ type: "full-reload" })).toThrow(/holds this reload/);
    expect(bar.holdReload).toHaveBeenCalledOnce();
  });

  it.each([["false", false], ["nothing", undefined], ["a promise", Promise.resolve(true)]])("lets the reload go when the bar answers %s", async (_name, answer) => {
    const { listener } = await listenerFor(fakeBar(answer));
    expect(() => listener({ type: "full-reload" })).not.toThrow();
  });

  it("lets the reload go when asking the bar fails", async () => {
    const { listener, warn } = await listenerFor({ isConnected: true, devServer: null, holdReload: () => { throw new Error("broken"); } });
    expect(() => listener({ type: "full-reload" })).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("still mounts the bar without import.meta.hot", async () => {
    const bar = fakeBar(true);
    await openPage(bar, "/app/", () => undefined);
    expect(bar.devServer).not.toBeNull();
  });
});

describe("a full reload in Vite's own client", () => {
  it("does not happen while the bar is busy, on each of several, and the page sees no error", async () => {
    const bar = fakeBar(true);
    const page = await openVitePage(bar);
    await page.fullReload();
    await page.fullReload("*");
    expect(bar.holdReload).toHaveBeenCalledTimes(2);
    expect(page.reload).not.toHaveBeenCalled();
    expect(page.pageErrors).toEqual([]);
    expect(page.captureErrors).toEqual([]);
  });

  it("leaves the page's other unhandled rejections to the page", async () => {
    const page = await openVitePage(fakeBar(true));
    const other = new Error("the page's own");
    void Promise.reject(other);
    await vi.waitFor(() => expect(page.pageErrors).toEqual([other]));
    expect(page.captureErrors).toEqual([other]);
  });

  it("happens once the bar is idle again", async () => {
    const bar = fakeBar(true);
    const page = await openVitePage(bar);
    await page.fullReload();
    bar.holdReload.mockReturnValue(false);
    await page.fullReload();
    expect(page.reload).toHaveBeenCalledOnce();
  });

  it("does not happen when the bar turns busy before Vite's timer reloads", async () => {
    const bar = fakeBar(false);
    const page = await openVitePage(bar);
    page.send();
    await new Promise(setImmediate);
    bar.holdReload.mockReturnValue(true);
    await new Promise((done) => setTimeout(done, RELOAD_WAIT_MS));
    expect(bar.holdReload).toHaveBeenCalledTimes(2);
    expect(page.reload).not.toHaveBeenCalled();
  });

  it("does not happen from Vite's pending timer once the bar holds a later one", async () => {
    const bar = fakeBar(false);
    const page = await openVitePage(bar);
    page.send();
    await new Promise(setImmediate);
    bar.holdReload.mockReturnValueOnce(true);
    await page.fullReload();
    expect(bar.holdReload).toHaveBeenCalledTimes(2);
    expect(page.reload).not.toHaveBeenCalled();
  });

  it("does not happen when an async listener of the page delays it past a later one the bar holds", async () => {
    const bar = fakeBar(false);
    const page = await openVitePage(bar);
    let release: (() => void) | undefined;
    page.hot.on("vite:beforeFullReload", () => release ? undefined : new Promise<void>((done) => { release = done; }));
    page.send();
    page.send();
    await new Promise((done) => setTimeout(done, RELOAD_WAIT_MS));
    expect(bar.holdReload).toHaveBeenCalledOnce();
    bar.holdReload.mockReturnValue(true);
    release!();
    await new Promise((done) => setTimeout(done, RELOAD_WAIT_MS));
    expect(bar.holdReload).toHaveBeenCalledTimes(2);
    expect(page.reload).not.toHaveBeenCalled();
  });

  it("is ended while the new page still loads, once the bar holds a later one", async () => {
    const bar = fakeBar(false);
    const page = await openVitePage(bar);
    await page.fullReload();
    expect(page.browser.state.loading).toBe(true);
    page.browser.navigate("push");
    bar.holdReload.mockReturnValue(true);
    await page.fullReload();
    expect(page.browser.state.loading).toBe(false);
    expect(page.reload).toHaveBeenCalledOnce();
    await page.fullReload();
    expect(page.browser.stop).toHaveBeenCalledOnce();
  });

  it("is held right after one that another listener cancelled", async () => {
    const bar = fakeBar(false);
    const page = await openVitePage(bar);
    let cancels = true;
    page.hot.on("vite:beforeFullReload", () => {
      if (cancels) throw new Error("cancelled by the page");
    });
    page.send();
    await new Promise(setImmediate);
    cancels = false;
    bar.holdReload.mockReturnValue(true);
    await page.fullReload();
    expect(bar.holdReload).toHaveBeenCalledTimes(2);
    expect(page.reload).not.toHaveBeenCalled();
    expect(page.browser.stop).not.toHaveBeenCalled();
  });

  it("happens when the user starts the held one from the busy bar", async () => {
    const bar = fakeBar(true);
    const page = await openVitePage(bar);
    await page.fullReload();
    page.browser.startReload();
    expect(bar.holdReload).toHaveBeenCalledOnce();
    expect(page.reload).toHaveBeenCalledOnce();
  });

  it("is held without the Navigation API, but not promised after one was let go", async () => {
    const bar = fakeBar(true);
    const page = await openVitePage(bar, "/app/", false);
    await page.fullReload();
    expect(page.reload).not.toHaveBeenCalled();
    bar.holdReload.mockReturnValue(false);
    page.send();
    await new Promise(setImmediate);
    bar.holdReload.mockReturnValue(true);
    await page.fullReload();
    expect(bar.holdReload).toHaveBeenCalledTimes(2);
    expect(page.reload).toHaveBeenCalledOnce();
  });

  it("is still held after a changed .html file of another page", async () => {
    const bar = fakeBar(true);
    const page = await openVitePage(bar);
    page.send("/other.html");
    await page.fullReload();
    expect(bar.holdReload).toHaveBeenCalledOnce();
    expect(page.reload).not.toHaveBeenCalled();
  });

  it("happens with a bar that has no holdReload", async () => {
    const page = await openVitePage({ isConnected: true, devServer: null });
    await page.fullReload();
    expect(page.reload).toHaveBeenCalledOnce();
    expect(page.warn).not.toHaveBeenCalled();
  });

  it("happens when the page has removed the bar", async () => {
    const bar = fakeBar(true);
    const page = await openVitePage(bar);
    bar.isConnected = false;
    await page.fullReload();
    expect(page.reload).toHaveBeenCalledOnce();
    expect(bar.holdReload).not.toHaveBeenCalled();
  });

  it("happens with a bar that has no dev-server link", async () => {
    const bar = fakeBar(true);
    const page = await openVitePage(bar);
    bar.devServer = null;
    await page.fullReload();
    expect(page.reload).toHaveBeenCalledOnce();
    expect(bar.holdReload).not.toHaveBeenCalled();
  });

  it.each([
    ["/app/", "/index.html", true],
    ["/app/docs/", "/docs/index.html", true],
    ["/app/other.html", "/other.html", true],
    ["/app/", "/other.html", false],
  ])("on %s for a changed %s asks the bar: %s, as Vite reloads that page", async (pathname, path, asks) => {
    const bar = fakeBar(true);
    const page = await openVitePage(bar, pathname);
    await page.fullReload(path);
    expect(bar.holdReload).toHaveBeenCalledTimes(asks ? 1 : 0);
    expect(page.reload).not.toHaveBeenCalled();
    bar.holdReload.mockReturnValue(false);
    await page.fullReload(path);
    expect(page.reload).toHaveBeenCalledTimes(asks ? 1 : 0);
  });
});
