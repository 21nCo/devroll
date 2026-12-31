import { createHmac } from "node:crypto";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPageAccess, daemonOrigin, OPEN_PATH, PROOF_PATH, readOpenAddress, sendJson, type PageAccess, type RouteMatch } from "./index.js";
import { daemonHoldsKey, takePageKey } from "./page-key.js";
import { send, startTestDaemon, stopTestDaemons, temporaryDirectory, type TestDaemon } from "./test-support.js";

const NAVIGATION = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "cross-site" };
const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };
type PageRoute = "open" | "prove" | "ping" | "save" | "web";

let directory: string;
let openFile: string;
let access: PageAccess;
let daemon: TestDaemon;

async function start(): Promise<void> {
  access = createPageAccess({ openFile, isPage: (pathname) => pathname === "/", isAsset: (pathname) => pathname.startsWith("/assets/") });
  const own = access;
  daemon = await startTestDaemon({
    readToken: (request) => own.readToken(request),
    onClose: () => own.close(),
    routes: {
      match(method, path): RouteMatch<PageRoute> {
        const proof = method === "GET" && path.startsWith(`${PROOF_PATH}/`) && path.slice(PROOF_PATH.length + 1);
        if (proof) return { kind: "found", name: "prove", params: { value: decodeURIComponent(proof) } };
        if (method === "GET") return { kind: "found", name: path === "/api/ping" ? "ping" : "web", params: {} };
        if (method === "POST" && path === OPEN_PATH) return { kind: "found", name: "open", params: {} };
        if (method === "POST" && path === "/api/save") return { kind: "found", name: "save", params: {} };
        return { kind: "not_found" };
      },
      handle(route, context) {
        const { response, headers, params } = context;
        switch (route) {
          case "open": return own.open(context);
          case "prove": return own.prove(context, params);
          case "ping": return sendJson(response, 200, { ok: true }, headers);
          case "save": return sendJson(response, 200, { saved: true }, headers);
          case "web": return sendJson(response, 200, { page: true }, headers);
        }
      },
    },
  });
  own.listening(daemon.info);
  await own.publish();
}

beforeEach(async () => {
  directory = await temporaryDirectory("open");
  openFile = join(directory, "open.html");
  await start();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await stopTestDaemons();
});

const codeNow = async () => (await readOpenAddress(openFile))!.split("#open=")[1]!;
const fromPage = (credential?: string) => ({
  method: "POST", token: false,
  headers: { ...SAME_ORIGIN, origin: daemonOrigin(daemon.info), ...(credential === undefined ? {} : { authorization: `Bearer ${credential}` }) },
});

describe("createPageAccess", () => {
  it("serves only the bare page and its assets without the key", async () => {
    expect((await send(daemon, "/", { token: false, headers: NAVIGATION })).status).toBe(200);
    expect((await send(daemon, "/assets/app.js", { token: false, headers: SAME_ORIGIN })).status).toBe(200);
    expect((await send(daemon, "/", { token: false, headers: SAME_ORIGIN })).status).toBe(200);
    for (const [path, headers] of [
      ["/", {}], ["/threads", NAVIGATION], ["/assets/app.js", {}], ["/assets/app.js", NAVIGATION], ["/api/ping", NAVIGATION],
      ["/api/ping", SAME_ORIGIN], ["/api/ping", { ...SAME_ORIGIN, origin: daemonOrigin(daemon.info) }], ["/assets/../api/ping", SAME_ORIGIN],
      ["/", { ...NAVIGATION, origin: "http://foreign.example" }],
    ] as const) {
      expect((await send(daemon, path, { token: false, headers })).status, `${path} ${JSON.stringify(headers)}`).toBe(401);
    }
  });

  it("refuses a write that has every header of the page but no key, or a wrong one", async () => {
    expect((await send(daemon, "/api/save", fromPage())).status).toBe(401);
    expect((await send(daemon, "/api/save", fromPage("0".repeat(64)))).status).toBe(401);
    expect((await send(daemon, "/api/save", fromPage(await codeNow()))).status).toBe(401);
    expect((await send(daemon, "/assets/app.js", { token: false, headers: { ...SAME_ORIGIN, authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await send(daemon, "/api/save", fromPage(daemon.info.token))).status).toBe(200);
  });

  it("proves that it holds the key without giving it away", async () => {
    const answer = await send(daemon, `${PROOF_PATH}/test-value`, { token: false, headers: SAME_ORIGIN });
    expect(answer.json()).toEqual({ proof: createHmac("sha256", daemon.info.token).update("test-value").digest("base64") });
    expect((await send(daemon, `${PROOF_PATH}/test-value`, { token: false, headers: NAVIGATION })).status).toBe(401);
    expect((await send(daemon, `${PROOF_PATH}/../api/ping`, { token: false, headers: SAME_ORIGIN })).status).toBe(401);
    expect((await send(daemon, PROOF_PATH, { ...fromPage(), headers: { ...fromPage().headers } })).status).toBe(401);
  });

  it("refuses the key when a page of another origin sends it", async () => {
    expect((await send(daemon, "/api/ping", { headers: { origin: "http://foreign.example" } })).status).toBe(403);
    expect((await send(daemon, "/api/ping", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await send(daemon, "/api/save", { method: "POST", headers: SAME_ORIGIN })).status).toBe(403);
  });

  it("writes an address that only the user can read, and gives the key for its code once", async () => {
    expect((await stat(openFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(openFile, "utf8")).not.toContain(daemon.info.token);
    const code = await codeNow();
    // A program without the page's own origin cannot trade the code, and does not use it up.
    expect((await send(daemon, OPEN_PATH, { method: "POST", token: false, headers: { authorization: `Bearer ${code}` } })).status).toBe(401);

    const answers = await Promise.all([send(daemon, OPEN_PATH, fromPage(code)), send(daemon, OPEN_PATH, fromPage(code))]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 401]);
    expect(answers.find(({ status }) => status === 200)!.json()).toEqual({ key: daemon.info.token });

    const next = await codeNow();
    expect(next).not.toBe(code);
    expect((await stat(openFile)).mode & 0o777).toBe(0o600);
    expect((await send(daemon, OPEN_PATH, fromPage(next))).status).toBe(200);
    expect(await readdir(directory)).toEqual(["open.html"]);
  });

  it("refuses the key and the code of an earlier start, and removes its file", async () => {
    const old = { key: daemon.info.token, code: await codeNow() };
    await daemon.close();
    await expect(stat(openFile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readOpenAddress(openFile)).toBeNull();
    await start();
    expect(daemon.info.token).not.toBe(old.key);
    expect((await send(daemon, "/api/ping", { token: false, headers: { ...SAME_ORIGIN, authorization: `Bearer ${old.key}` } })).status).toBe(401);
    expect((await send(daemon, OPEN_PATH, fromPage(old.key))).status).toBe(401);
    expect((await send(daemon, OPEN_PATH, fromPage(old.code))).status).toBe(401);
  });

  it("leaves the file of a running daemon alone when a second start never published", async () => {
    await createPageAccess({ openFile, isPage: () => true, isAsset: () => false }).close();
    expect(await readOpenAddress(openFile)).not.toBeNull();
    await rm(openFile);
  });
});

describe("takePageKey", () => {
  /** A tab at the daemon's page: its address, history and session storage, and a fetch with a page's headers. */
  function tab(hash: string, kept = new Map<string, string>()) {
    const shown = { hash };
    const asked: string[] = [];
    vi.stubGlobal("location", { get hash() { return shown.hash; }, pathname: "/", search: "" });
    vi.stubGlobal("history", { replaceState: (_state: unknown, _title: string, url: string) => { shown.hash = new URL(url, "http://127.0.0.1").hash; } });
    vi.stubGlobal("sessionStorage", {
      getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value), removeItem: (name: string) => void kept.delete(name),
    });
    vi.stubGlobal("fetch", async (path: string, init: { method?: string; headers?: Record<string, string> }) => {
      asked.push(JSON.stringify([path, init]));
      const answer = await send(daemon, path, { method: init.method ?? "GET", token: false, headers: { ...SAME_ORIGIN, ...(init.method ? { origin: daemonOrigin(daemon.info) } : {}), ...init.headers } });
      return { status: answer.status, ok: answer.status === 200, json: async () => answer.json() };
    });
    return { shown, kept, asked };
  }

  it("trades the code for the key, clears the address and keeps the key for a reload", async () => {
    const { shown, kept } = tab(`#open=${await codeNow()}`);
    expect(await takePageKey()).toBe(daemon.info.token);
    expect(shown.hash).toBe("");
    const { asked } = tab("", kept);
    expect(await takePageKey()).toBe(daemon.info.token);
    expect(await daemonHoldsKey("0".repeat(64))).toBe(false);
    // What answers may be another program: the question holds no key.
    expect(asked).toHaveLength(2);
    expect(asked.join()).not.toContain(daemon.info.token);
  });

  it("has no key at a bare address, with a used code, or with the key of an earlier start", async () => {
    tab("");
    expect(await takePageKey()).toBeNull();
    const code = await codeNow();
    tab(`#open=${code}`);
    await takePageKey();
    const used = tab(`#open=${code}`);
    expect(await takePageKey()).toBeNull();
    expect(used.shown.hash).toBe("");
    const { kept } = tab("", new Map([["devroll:page-key", "0".repeat(64)]]));
    expect(await takePageKey()).toBeNull();
    expect(kept.size).toBe(0);
  });
});

describe("what a page may do beyond the bare document", () => {
  const options = { isPage: (pathname: string) => pathname === "/" || pathname.startsWith("/threads/"), isAsset: () => false };
  const ask = (own: PageAccess, method: string, url: string, headers: Record<string, string>) =>
    own.readToken({ method, url, headers: { ...headers } } as unknown as Parameters<PageAccess["readToken"]>[0]);
  const origin = () => daemonOrigin(daemon.info);

  it("opens a page of its own alone, whatever it is asked for", async () => {
    const file = join(directory, "other.html");
    const own = createPageAccess({ openFile: file, ...options });
    own.listening(daemon.info);
    for (const [target, path] of [["/threads/one", "/threads/one"], [undefined, "/"], ["/api/ping", "/"], ["http://foreign.example/threads/x", "/"], ["//foreign.example/threads/x", "/"], ["/threads/\"</script>", "/threads/%22%3C/script%3E"]] as const) {
      await own.publish(target);
      expect((await readOpenAddress(file))!.split("#open=")[0]).toBe(`${origin()}${path}`);
      expect((await readFile(file, "utf8")).match(/<\/script/g)).toHaveLength(1);
    }
    await own.close();
  });

  it("keeps the page asked for last when an earlier code is used, and writes nothing after it closed", async () => {
    const file = join(directory, "order.html");
    const own = createPageAccess({ openFile: file, ...options });
    own.listening(daemon.info);
    const use = async (code: string) => {
      const request = { headers: { authorization: `Bearer ${code}` } };
      const response = { writeHead: () => response, setHeader: () => response, end: () => response };
      await own.open({ request, response, headers: {}, info: daemon.info } as unknown as Parameters<PageAccess["open"]>[0]);
    };
    const read = async () => (await readOpenAddress(file))!.split("#open=");
    await own.publish("/threads/one");
    const [, first] = await read();
    // The second page is asked for while the first one's code is on its way.
    await Promise.all([own.publish("/threads/two"), use(first!)]);
    const [page, second] = await read();
    expect(page).toBe(`${origin()}/threads/two`);
    await use(second!);
    const [after, third] = await read();
    expect(after).toBe(`${origin()}/`);
    expect(new Set([first, second, third]).size).toBe(3);
    const late = own.publish("/threads/three");
    await Promise.all([late.catch(() => undefined), own.close()]);
    await expect(own.publish()).rejects.toThrow("does not listen");
    expect(await readOpenAddress(file)).toBeNull();
  });

  it("takes the pass for the page's own pictures, and a request to open from the page alone", () => {
    const own = createPageAccess({ openFile, ...options, isPicture: (pathname) => pathname.startsWith("/pictures/"), askPath: "/ask" });
    own.listening(daemon.info);
    const { token } = daemon.info;
    const page = { ...SAME_ORIGIN, origin: origin() };
    expect(ask(own, "GET", `/pictures/a?pass=${own.picturePass}`, SAME_ORIGIN)).toBe(token);
    expect(ask(own, "POST", "/ask", page)).toBe(token);
    for (const [method, url, headers] of [
      ["GET", "/pictures/a", SAME_ORIGIN], ["GET", `/pictures/a?pass=${token}`, SAME_ORIGIN], ["GET", `/pictures/a?pass=${own.picturePass}`, {}], ["GET", `/pictures/a?pass=${own.picturePass}`, NAVIGATION],
      ["GET", `/api/ping?pass=${own.picturePass}`, SAME_ORIGIN], ["POST", `/pictures/a?pass=${own.picturePass}`, page],
      ["GET", "/ask", SAME_ORIGIN], ["POST", "/ask", SAME_ORIGIN], ["POST", "/ask", { ...page, "sec-fetch-site": "cross-site" }], ["POST", "/ask", { ...page, origin: "http://foreign.example" }], ["POST", "/ask/more", page],
    ] as const) expect(ask(own, method, url, headers), `${method} ${url} ${JSON.stringify(headers)}`).toBeNull();
    const plain = createPageAccess({ openFile, ...options });
    plain.listening(daemon.info);
    expect(ask(plain, "GET", `/pictures/a?pass=${plain.picturePass}`, SAME_ORIGIN)).toBeNull();
    expect(ask(plain, "POST", "/ask", page)).toBeNull();
  });
});

it("shares the key between the tabs of an address only when asked", async () => {
  const kept = new Map<string, string>();
  const storage = { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value), removeItem: (name: string) => void kept.delete(name) };
  vi.stubGlobal("location", { hash: `#open=${await codeNow()}`, pathname: "/", search: "" });
  vi.stubGlobal("history", { replaceState: () => undefined });
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("fetch", async (path: string, init: { method?: string; headers?: Record<string, string> }) => {
    const answer = await send(daemon, path, { method: init.method ?? "GET", token: false, headers: { ...SAME_ORIGIN, ...(init.method ? { origin: daemonOrigin(daemon.info) } : {}), ...init.headers } });
    return { status: answer.status, ok: answer.status === 200, json: async () => answer.json() };
  });
  expect(await takePageKey({ allTabs: true })).toBe(daemon.info.token);
  expect([...kept.values()]).toEqual([daemon.info.token]);
  vi.stubGlobal("location", { hash: "", pathname: "/", search: "" });
  expect(await takePageKey({ allTabs: true })).toBe(daemon.info.token);
  expect(await takePageKey()).toBeNull();
});
