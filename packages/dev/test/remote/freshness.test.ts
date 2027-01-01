import { EventEmitter, once } from "node:events";
import http from "node:http";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { Duplex, PassThrough, Writable } from "node:stream";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createFreshnessGate,
  FRESHNESS_STATUS_PATH, PREVIEW_STOPPED_HEADER,
  type FreshnessGate,
  type FreshnessGateOptions,
} from "../../src/remote/freshness.js";

class CapturedWrites extends Writable {
  readonly chunks: Buffer[] = [];

  _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void) {
    this.chunks.push(chunk);
    done();
  }

  get body() { return Buffer.concat(this.chunks).toString(); }
}

class Response extends CapturedWrites {
  code = 0;
  headers: http.OutgoingHttpHeaders = {};
  headersSent = false;

  writeHead(code: number, headers: http.OutgoingHttpHeaders) {
    this.code = code;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }
}

class Socket extends Duplex {
  readonly chunks: Buffer[] = [];

  _read() {}

  _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void) {
    this.chunks.push(chunk);
    done();
  }

  get sent() { return Buffer.concat(this.chunks).toString(); }
}

function upstreamReply(statusCode: number, headers: http.IncomingHttpHeaders) {
  return Object.assign(new PassThrough(), { statusCode, headers, complete: false });
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Drive both sides of the gate with streams and events, with no TCP listeners. */
async function fixture(options?: FreshnessGateOptions) {
  const gateEvents = new EventEmitter();
  const listen = vi.fn((_port: number, _host: string, callback: () => void) => callback());
  const close = vi.fn((callback: () => void) => callback());
  const server = Object.assign(gateEvents, { listen, close, address: () => ({ port: 31300 }) });
  vi.spyOn(http, "createServer").mockImplementation(((handler: http.RequestListener) => {
    server.on("request", handler);
    return server;
  }) as unknown as typeof http.createServer);

  const upstreams: Array<{ options: http.RequestOptions; stream: CapturedWrites }> = [];
  vi.spyOn(http, "request").mockImplementation(((options: http.RequestOptions) => {
    const stream = new CapturedWrites({ autoDestroy: false });
    upstreams.push({ options, stream });
    return stream;
  }) as unknown as typeof http.request);

  const gate = await createFreshnessGate(options);
  closers.push(() => gate.close());
  const streams: Duplex[] = [];
  closers.push(async () => { for (const stream of streams) stream.destroy(); });

  function request(url: string, headers: http.IncomingHttpHeaders = {}, method = "GET", body = "") {
    const request = Object.assign(new PassThrough(), { method, url, headers });
    streams.push(request);
    const response = new Response();
    server.emit("request", request, response);
    request.end(body);
    return response;
  }

  function upgrade(head = "", headers: http.IncomingHttpHeaders = {}) {
    const client = new Socket();
    streams.push(client);
    server.emit("upgrade", {
      method: "GET",
      url: "/hot?protocol=test",
      headers: {
        host: "test.localhost", upgrade: "websocket", "x-forwarded-proto": "https",
        origin: "https://test.localhost", ...headers,
      },
    }, client, Buffer.from(head));
    return client;
  }

  function respond(code: number, headers: http.IncomingHttpHeaders, body: string, index = upstreams.length - 1) {
    const reply = upstreamReply(code, headers);
    upstreams[index].stream.emit("response", reply);
    reply.complete = true;
    reply.end(body);
  }

  async function status() {
    const response = request(FRESHNESS_STATUS_PATH);
    await finished(response);
    return { code: response.code, headers: response.headers, body: JSON.parse(response.body) };
  }

  return { gate, request, upgrade, status, respond, upstreams, listen, close };
}

function ready(gate: FreshnessGate, generation = 1) {
  gate.setTarget({ port: 31301, generation });
  gate.setState({ state: "ready" });
}

async function finished(stream: Writable) {
  if (!stream.writableFinished) await once(stream, "finish");
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("freshness gate", () => {
  it("keeps the socket path under a private parent after the gate closes", async () => {
    const gate = await createFreshnessGate({ privateSocket: true });
    const parent = path.dirname(path.dirname(gate.socketPath!));
    await gate.close();
    const info = await lstat(parent);
    expect(info.isDirectory()).toBe(true);
    expect(info.uid).toBe(process.getuid?.());
    expect(info.mode & 0o777).toBe(0o700);
  });

  it("binds loopback and filters both sides while streaming ordinary requests and replies", async () => {
    const { gate, request, upstreams, listen } = await fixture();
    expect(gate.host).toBe("127.0.0.1");
    expect(listen).toHaveBeenCalledWith(0, "127.0.0.1", expect.any(Function));
    ready(gate);

    const response = request("/api?q=test", {
      host: "test.localhost",
      cookie: "session=test-cookie",
      authorization: "Bearer test-api-token",
      connection: "keep-alive, x-hop",
      "x-hop": "test-hop",
      "content-type": "text/plain",
    }, "POST", "test-body");
    const upstream = upstreams[0];
    await finished(upstream.stream);
    expect(upstream.stream.body).toBe("test-body");
    expect(upstream.options).toMatchObject({
      host: "127.0.0.1", port: 31301, method: "POST", path: "/api?q=test",
      headers: { host: "test.localhost", "content-type": "text/plain" },
    });
    for (const header of ["cookie", "authorization", "connection", "x-hop"]) {
      expect(upstream.options.headers).not.toHaveProperty(header);
    }

    const reply = upstreamReply(201, {
      "content-type": "application/json", "content-encoding": "test-encoding",
      "set-cookie": ["session=test-cookie"], connection: "x-reply-hop", "x-reply-hop": "test-hop",
    });
    upstream.stream.emit("response", reply);
    reply.write('{"test":');
    await tick();
    expect(response.body).toBe('{"test":');
    expect(response.writableFinished).toBe(false);
    reply.complete = true;
    reply.end("true}");
    await finished(response);
    expect(response.code).toBe(201);
    expect(response.headers).toEqual({ "content-type": "application/json", "content-encoding": "test-encoding" });
    expect(response.body).toBe('{"test":true}');
  });

  it.each(["POST", "GET", "DELETE", "OPTIONS"])("frames an unknown-length %s body for the upstream", async (method) => {
    const { gate, request, upstreams } = await fixture();
    ready(gate);
    request("/upload", { "transfer-encoding": "chunked" }, method, "test-body");
    const upstream = upstreams[0];
    await finished(upstream.stream);
    expect(upstream.options.headers).toMatchObject({ "transfer-encoding": "chunked" });
    expect(upstream.stream.body).toBe("test-body");
  });

  it("publishes only after explicit readiness, retains the last acknowledged generation during copies, and drains a commit queue on ack", async () => {
    const { gate, request, status, respond, upstreams } = await fixture();
    gate.setTarget({ port: 31301, generation: 1 });
    expect(await status()).toMatchObject({ code: 503, body: { state: "stale", reason: "disconnected" } });
    expect(upstreams).toHaveLength(0);

    gate.setState({ state: "ready" });
    const initial = await status();
    gate.setState({ state: "pending" });
    gate.setTarget({ port: 31301, generation: 2 });
    expect(await status()).toMatchObject({ body: { state: "pending", generation: 1, epoch: initial.body.epoch } });

    const ordinary = request("/ordinary");
    respond(200, { "content-type": "text/plain" }, "ordinary");
    await finished(ordinary);
    expect(ordinary.body).toBe("ordinary");

    gate.setState({ state: "committing" });
    const queued = request("/queued");
    expect(upstreams).toHaveLength(1);
    expect(await status()).toMatchObject({ body: { state: "committing", generation: 1 } });

    gate.setState({ state: "ready" });
    expect(upstreams).toHaveLength(2);
    respond(200, { "content-type": "text/plain" }, "acknowledged");
    await finished(queued);
    expect(queued.body).toBe("acknowledged");
    expect(await status()).toMatchObject({ body: { state: "ready", generation: 2, epoch: initial.body.epoch } });
  });

  it("fails a commit on queue overflow and requires a new explicit publication", async () => {
    const { gate, request, status, upstreams } = await fixture({ maxQueuedRequests: 1 });
    ready(gate);
    const initial = await status();
    gate.setState({ state: "committing" });

    const queued = request("/one");
    const excess = request("/two");
    await Promise.all([finished(queued), finished(excess)]);
    expect(upstreams).toHaveLength(0);
    for (const reply of [queued, excess]) {
      expect(reply.code).toBe(503);
      expect(reply.headers["cache-control"]).toBe("no-store");
    }
    expect(await status()).toMatchObject({ body: { state: "stale", reason: "copy-failed" } });
    expect(() => gate.setState({ state: "ready" })).toThrow();
    ready(gate, 2);
    expect((await status()).body.epoch).not.toBe(initial.body.epoch);
  });

  it("fails a commit at its deadline and expires confirmed readiness at the supplied wall-clock time", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { gate, request, status } = await fixture({ commitTimeoutMs: 25 });
    ready(gate);
    gate.setState({ state: "committing" });
    const queued = request("/queued");
    await vi.advanceTimersByTimeAsync(25);
    await finished(queued);
    expect(queued.code).toBe(503);
    expect(await status()).toMatchObject({ body: { reason: "copy-failed" } });

    gate.setTarget({ port: 31301, generation: 2 });
    gate.setState({ state: "ready", expiresAt: Date.now() + 50 });
    await vi.advanceTimersByTimeAsync(50);
    expect(await status()).toMatchObject({ code: 503, body: { reason: "expired" } });
  });

  it("can publish a verified extension after the previous gate lease expires", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { gate, status } = await fixture();
    gate.setTarget({ port: 31301, generation: 1 });
    expect(gate.setState({ state: "ready", expiresAt: Date.now() + 50 })).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(await status()).toMatchObject({ code: 503, body: { reason: "expired" } });
    gate.setTarget({ port: 31301, generation: 2 });
    expect(gate.setState({ state: "ready", expiresAt: Date.now() + 50 })).toBe(true);
    expect(await status()).toMatchObject({ code: 200, body: { generation: 2 } });
  });

  it("preserves same-origin WebSockets and both head buffers, then tears down streams on invalidation", async () => {
    const { gate, request, upgrade, status, upstreams } = await fixture();
    ready(gate);
    const wrongOrigin = upgrade("", { origin: "https://other.test" });
    expect(wrongOrigin.sent).toContain("403 Forbidden");
    expect(upstreams).toHaveLength(0);

    const client = upgrade("client-head", {
      cookie: "session=test-cookie", authorization: "Bearer test-api-token", "sec-websocket-protocol": "test-hmr",
    });
    const handshake = upstreams[0];
    expect(handshake.options).toMatchObject({
      host: "127.0.0.1", port: 31301, path: "/hot?protocol=test",
      headers: { origin: "https://test.localhost", connection: "Upgrade", upgrade: "websocket", "sec-websocket-protocol": "test-hmr" },
    });
    expect(handshake.options.headers).not.toHaveProperty("cookie");
    expect(handshake.options.headers).not.toHaveProperty("authorization");
    const peer = new Socket();
    handshake.stream.emit("upgrade", {
      headers: { upgrade: "websocket", "set-cookie": ["session=test-cookie"], "sec-websocket-protocol": "test-hmr" },
    }, peer, Buffer.from("upstream-head"));
    expect(client.sent).toMatch(/^HTTP\/1.1 101 .+\r\n[\s\S]*\r\n\r\nupstream-head$/);
    expect(client.sent.toLowerCase()).not.toContain("set-cookie");
    expect(peer.sent).toBe("client-head");

    gate.setState({ state: "pending" });
    ready(gate, 2);
    client.push("client-frame");
    peer.push("upstream-frame");
    await tick();
    expect(client.sent.endsWith("upstream-headupstream-frame")).toBe(true);
    expect(peer.sent).toBe("client-headclient-frame");

    const unsent = request("/waiting-for-headers");
    const partial = request("/streaming");
    const reply = upstreamReply(200, { "content-type": "text/event-stream" });
    upstreams[2].stream.emit("response", reply);
    reply.write("data: test\n\n");
    gate.setState({ state: "restarting" });
    await Promise.all([finished(unsent), tick()]);
    expect(unsent.code).toBe(503);
    expect(upstreams[1].stream.destroyed).toBe(true);
    expect(upstreams[2].stream.destroyed).toBe(true);
    expect(partial.destroyed).toBe(true);
    expect(peer.destroyed).toBe(true);
    expect(client.destroyed).toBe(true);
    expect(await status()).toMatchObject({ code: 503, body: { reason: "restarting" } });
  });

  it("latches transport loss and strips cookies on a rejected upgrade", async () => {
    const { gate, request, upgrade, status, upstreams, respond, close } = await fixture();
    ready(gate);
    const rejected = upgrade();
    respond(401, { "content-type": "text/plain", "set-cookie": ["session=test-cookie"] }, "denied");
    await finished(rejected);
    expect(rejected.sent).toContain("401 Unauthorized");
    expect(rejected.sent.toLowerCase()).not.toContain("set-cookie");
    expect(rejected.sent.endsWith("denied")).toBe(true);

    const dropped = request("/dropped");
    upstreams[1].stream.emit("error", new Error("test disconnect"));
    await finished(dropped);
    expect(dropped.code).toBe(503);
    expect(await status()).toMatchObject({ code: 503, body: { reason: "disconnected" } });
    expect(gate.close()).toBe(gate.close());
    await gate.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("requests a complete identity document for browser navigations", async () => {
    const { gate, request, respond, upstreams } = await fixture();
    ready(gate);
    const response = request("/", {
      "sec-fetch-dest": "document",
      "accept-encoding": "gzip",
      "if-none-match": '"local-preview"',
      "if-modified-since": "Mon, 01 Jan 2024 00:00:00 GMT",
      "if-range": '"local-preview"',
      "range": "bytes=0-99",
    });
    const headers = upstreams[0]!.options.headers;
    expect(headers).toMatchObject({ "accept-encoding": "identity" });
    for (const header of ["if-none-match", "if-modified-since", "if-range", "range"]) {
      expect(headers).not.toHaveProperty(header);
    }
    respond(200, { "content-type": "text/html" }, "<html><head></head><body>Preview</body></html>");
    await finished(response);
    expect(response.code).toBe(200);
    expect(response.body).toContain("data-devroll-epoch");
  });

  it("passes HTML fragments and their cache validators through intact", async () => {
    const { gate, request, respond, upstreams } = await fixture();
    ready(gate);
    const response = request("/fragment", { "sec-fetch-dest": "empty", "if-none-match": '"fragment"' });
    expect(upstreams[0]!.options.headers).toMatchObject({ "if-none-match": '"fragment"' });
    respond(200, { "content-type": "text/html" }, "<p>Fragment</p>");
    await finished(response);
    expect(response.body).toBe("<p>Fragment</p>");
  });

  it("injects at the HTML head, removes stale validators and refuses unsupported HTML", async () => {
    const { gate, request, respond } = await fixture({ maxHtmlBytes: 256 });
    ready(gate);
    const html = request("/info");
    respond(404, {
      "content-type": "text/html", "cache-control": "max-age=60", "set-cookie": ["session=test-cookie"],
      etag: '"test"', "content-length": "66",
    }, '<!doctype html><html lang="en"><head><title>Test</title></head><body>Info</body></html>');
    await finished(html);
    expect(html.code).toBe(404);
    expect(html.headers).toEqual({
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
    });
    expect(html.body).toMatch(/^<!doctype html><html lang="en"><head><script data-devroll-epoch="/);
    expect(html.body).toContain("<title>Test</title></head><body>Info</body></html>");

    const unsafe: Array<[http.IncomingHttpHeaders, string]> = [
      [{ "content-encoding": "gzip" }, "test-compressed-html"],
      [{ "content-security-policy": "script-src 'none'" }, "<p>test</p>"],
      [{}, '<meta data-test=">" HTTP-EQUIV ="content-security-policy" content="script-src \'none\'">'],
      [{}, "a".repeat(257)],
    ];
    for (const [headers, body] of unsafe) {
      const response = request("/unsupported");
      respond(200, { "content-type": "text/html", ...headers }, body);
      await finished(response);
      expect(response.code).toBe(503);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body).not.toContain(body);
      expect(response.body).not.toContain("<script");
    }
  });
});

describe("freshness browser client", () => {
  it("uses a fixed script, revalidates on visibility and expiry, and reloads after ready recovery", async () => {
    const { gate, request, respond, status } = await fixture();
    ready(gate);
    const documentResponse = request("/page?test=%3Cscript%3E");
    respond(200, { "content-type": "text/html" }, "<!doctype html><p>Test</p>");
    await finished(documentResponse);
    const match = /<script data-devroll-epoch="([^"]+)">([\s\S]*?)<\/script>/.exec(documentResponse.body)!;
    const [, epoch, script] = match;
    expect(epoch).toBe((await status()).body.epoch);
    expect(script).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write|test=%3Cscript/i);

    gate.setState({ state: "installing" });
    const unavailable = request("/page");
    await finished(unavailable);
    expect(unavailable.body).toContain(`<script data-devroll-epoch="">${script}</script>`);

    let now = 0;
    const listeners = new Map<string, () => Promise<void>>();
    const notices: Array<{ textContent?: string }> = [];
    const reload = vi.fn();
    const createElement = vi.fn(() => ({ isConnected: true, style: {}, setAttribute: vi.fn() }));
    let expiryCallback: (() => void) | undefined;
    const scheduleExpiry = vi.fn((fn: () => void) => { expiryCallback = fn; return 1; });
    let answer = { state: "pending", generation: 1, epoch };
    const fetch = vi.fn<(url: URL, options: { credentials: string; cache: string; redirect: string }) => Promise<{
      ok: boolean; status: number; json: () => Promise<typeof answer>;
    }>>(async () => ({
      ok: true, status: 200, json: async () => answer,
    }));
    const interval = vi.fn();
    runInNewContext(script, {
      AbortController, Date: { now: () => now }, URL, fetch, setInterval: interval,
      setTimeout: scheduleExpiry, clearTimeout: vi.fn(),
      document: {
        currentScript: { getAttribute: () => epoch },
        addEventListener: (name: string, listener: () => Promise<void>) => listeners.set(name, listener),
        createElement, body: { appendChild: (notice: { textContent?: string }) => notices.push(notice) },
        baseURI: "https://other.test/",
      },
      window: { addEventListener: vi.fn() },
      location: { origin: "https://test.localhost", reload },
    });
    await tick();
    expect(interval).toHaveBeenCalledWith(expect.any(Function), 2_000);
    expect(scheduleExpiry).toHaveBeenLastCalledWith(expect.any(Function), 6_000);
    expect(String(fetch.mock.calls[0][0])).toBe(`https://test.localhost${FRESHNESS_STATUS_PATH}`);
    expect(fetch.mock.calls[0][1]).toMatchObject({ credentials: "omit", cache: "no-store", redirect: "error" });
    expect(notices).toHaveLength(0);

    now = 6_000;
    expiryCallback!();
    expect(notices).toEqual([expect.objectContaining({ textContent: "Connection to the other machine lost. Trying again." })]);
    await listeners.get("visibilitychange")!();
    expect(reload).not.toHaveBeenCalled();

    fetch.mockResolvedValueOnce({ ok: false, status: 503, headers: new Headers({ [PREVIEW_STOPPED_HEADER]: "1" }), json: async () => answer } as never);
    await listeners.get("visibilitychange")!();
    expect(notices).toEqual([expect.objectContaining({ textContent: expect.stringContaining("Preview stopped on this computer.") })]);

    answer = { state: "ready", generation: 2, epoch: "test-recovered-epoch" };
    await listeners.get("visibilitychange")!();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
