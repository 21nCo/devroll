import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { daemonLinks } from "../evidence/screenshots/compare/pair";
import { createHostClient } from "../settings/api";

const KEY = "0".repeat(64);
const PASS = "1".repeat(64);
const REF = `sha256:${"a".repeat(64)}`;

let asked: { url: string; init: RequestInit }[];
let answers: () => Response;
let holds: boolean;
let lost: boolean | undefined;

async function connected() {
  const daemon = await import("./daemon");
  daemon.connect({ key: KEY, proves: vi.fn(async () => holds), onlost: (now) => { lost = now; } });
  return daemon;
}

beforeEach(() => {
  asked = [];
  holds = true;
  lost = undefined;
  answers = () => Response.json({});
  localStorage.clear();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    asked.push({ url, init });
    return answers();
  });
});
afterEach(() => vi.unstubAllGlobals());

it("sends the key in a header alone, and nothing at all to a program that cannot prove it holds the key", async () => {
  const { daemonFetch } = await connected();
  await daemonFetch("/api/reviews", { headers: { accept: "application/json" } });
  expect(asked).toEqual([{ url: "/api/reviews", init: { credentials: "omit", headers: { accept: "application/json", authorization: `Bearer ${KEY}` } } }]);
  expect(lost).toBe(false);
  holds = false;
  await expect(daemonFetch("/api/reviews/a/decide", { method: "POST", body: "private" })).rejects.toThrow("stopped or started again");
  expect(asked).toHaveLength(1);
  expect(lost).toBe(true);
});

it("sends the settings client's JSON headers along with the daemon key", async () => {
  const { daemonFetch } = await connected();
  const client = createHostClient(daemonFetch as typeof fetch);
  answers = () => Response.json({ appearance: "dark" });

  expect(await client.setAppearance!("dark")).toBe("dark");
  expect(asked).toHaveLength(1);
  const { url, init } = asked[0]!;
  expect({ url, method: init.method }).toEqual({ url: "/api/settings", method: "PUT" });
  expect(Object.fromEntries(new Headers(init.headers))).toEqual({
    accept: "application/json",
    "content-type": "application/json",
    authorization: `Bearer ${KEY}`,
  });
});

it("reads events with the key and ends when the daemon does", async () => {
  const { openDaemonEvents } = await connected();
  const chunks = ["id: 1\ndata: {\"seq", "uence\":1}\n\n: keep-alive\n\nid: 2\ndata: {\"sequence\":2}\n\n"];
  answers = () => new Response(new ReadableStream({ start(stream) {
    for (const chunk of chunks) stream.enqueue(new TextEncoder().encode(chunk));
    stream.close();
  } }));
  const source = openDaemonEvents("/api/reviews/a/events?cursor=0");
  const read: string[] = [];
  const opened = vi.fn();
  source.onopen = opened;
  source.onmessage = ({ data }) => read.push(data as string);
  await new Promise<void>((resolve) => { source.onerror = () => resolve(); });
  expect(opened).toHaveBeenCalledOnce();
  expect(read).toEqual(['{"sequence":1}', '{"sequence":2}']);
  expect(source.readyState).toBe(2);
  expect(asked[0]!.url).not.toContain(KEY);
});

it("ends a refused stream, and says nothing after it was closed", async () => {
  const { openDaemonEvents } = await connected();
  answers = () => new Response(null, { status: 401 });
  const refused = openDaemonEvents("/events");
  await new Promise<void>((resolve) => { refused.onerror = () => resolve(); });
  expect(refused.readyState).toBe(2);
  const closed = openDaemonEvents("/events");
  closed.onerror = vi.fn();
  closed.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(closed.onerror).not.toHaveBeenCalled();
});

it("saves a download under the daemon's name, from an address without the key or the pass", async () => {
  const daemon = await connected();
  answers = () => Response.json({ links: "http://127.0.0.1:1", pictures: PASS, kept: {} });
  await daemon.restorePage();
  answers = () => new Response("file", { headers: { "content-disposition": 'attachment; filename="weekly.html"' } });
  const saved = vi.fn();
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:test", revokeObjectURL: () => undefined }));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved(this.href, this.download); });
  await daemon.downloadFromDaemon("/api/reviews/a/export?format=html");
  expect(saved).toHaveBeenCalledWith("blob:test", "weekly.html");
  expect(asked.at(-1)!.url).toBe("/api/reviews/a/export?format=html");
  answers = () => new Response(null, { status: 404 });
  await expect(daemon.downloadFromDaemon("/x")).rejects.toThrow("404");
});

it("ends the authenticated download fetch when the page is left", async () => {
  const { downloadFromDaemon } = await connected();
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    asked.push({ url, init });
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
  });
  const url = "/api/reviews/a/export?format=html&pair=sheet&attempt=click";
  const download = downloadFromDaemon(url);
  const cancelled = expect(download).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(asked[0]).toMatchObject({ url, init: { headers: { authorization: `Bearer ${KEY}` } } });
  window.dispatchEvent(new Event("pagehide"));
  await cancelled;
});

it("puts the pass on pictures and masks alone, and brings back what the page kept", async () => {
  const daemon = await connected();
  answers = () => Response.json({ links: "http://127.0.0.1:7000", pictures: PASS, kept: { "diffpanel:appearance": "dark", "diffpanel:roadmap-open:a": "false" } });
  expect(await daemon.restorePage()).toEqual({ links: "http://127.0.0.1:7000" });
  expect(localStorage.getItem("diffpanel:appearance")).toBe("dark");
  expect(localStorage.getItem("diffpanel:roadmap-open:a")).toBe("false");
  expect(daemonLinks.image(REF)).toBe(`/api/assets/${encodeURIComponent(REF)}?pass=${PASS}`);
  expect(daemonLinks.mask(REF, REF)).toMatch(new RegExp(`^/api/assets/diff\\?before=.*&after=.*&pass=${PASS}$`));
  daemon.keep("diffpanel:screenshot-compare-mode", "side");
  expect(localStorage.getItem("diffpanel:screenshot-compare-mode")).toBe("side");
  await vi.waitFor(() => expect(asked.at(-1)).toMatchObject({ url: "/api/page", init: { method: "PUT", body: '{"name":"diffpanel:screenshot-compare-mode","value":"side"}' } }));
});

it("asks for no picture once the daemon has gone", async () => {
  const { daemonFetch, pictureUrl } = await connected();
  holds = false;
  await expect(daemonFetch("/api/reviews")).rejects.toThrow();
  expect(pictureUrl(`/api/assets/${REF}`)).toBe("data:,");
});
