import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createEventHub, eventHubProtocols, tokenFromProtocols, type EventHub } from "./events.js";
import { composeRoutes, daemonOrigin } from "./index.js";
import { bearerToken, startTestDaemon, stopTestDaemons, type TestDaemon } from "./test-support.js";

const PROTOCOL = "test.v1";
const PREFIX = "test.token.";
const KIB = 1024;

interface TestEvent {
  readonly sequence: number;
  readonly pad?: string;
}

const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await stopTestDaemons();
});

async function start(options: { maxBufferedBytes?: number; heartbeatMs?: number; allowOwnOrigin?: boolean } = {}) {
  const hub: EventHub<TestEvent> = createEventHub<TestEvent>({
    protocol: PROTOCOL,
    tokenProtocolPrefix: PREFIX,
    ...(options.maxBufferedBytes === undefined ? {} : { maxBufferedBytes: options.maxBufferedBytes }),
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
  });
  const daemon = await startTestDaemon({
    routes: composeRoutes([]),
    upgrade: hub.upgrade,
    readToken: (request) => bearerToken(request.headers.authorization),
    ...(options.allowOwnOrigin ? { allowOwnOrigin: true } : {}),
  });
  return { hub, daemon };
}

interface Client {
  readonly socket: WebSocket;
  readonly received: TestEvent[];
  readonly closed: Promise<number>;
}

function open(daemon: TestDaemon, protocols: string[], headers: Record<string, string> = {}, path = "/events"): WebSocket {
  const socket = new WebSocket(`ws://127.0.0.1:${daemon.info.port}${path}`, protocols, { headers });
  sockets.push(socket);
  return socket;
}

async function connect(daemon: TestDaemon, headers: Record<string, string> = {}): Promise<Client> {
  const socket = open(daemon, eventHubProtocols(PROTOCOL, PREFIX, daemon.info.token), headers);
  const received: TestEvent[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data)) as TestEvent));
  const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return { socket, received, closed };
}

/** The HTTP status a refused upgrade answers with. */
function refusal(socket: WebSocket): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
    socket.once("open", () => reject(new Error("The upgrade was accepted")));
    socket.once("error", () => undefined);
  });
}

describe("tokenFromProtocols", () => {
  it("reads the one token offered beside the protocol", () => {
    expect(tokenFromProtocols(`${PROTOCOL}, ${PREFIX}abc`, PROTOCOL, PREFIX)).toBe("abc");
    expect(tokenFromProtocols(`${PREFIX}abc,${PROTOCOL}`, PROTOCOL, PREFIX)).toBe("abc");
  });

  it("reads nothing without the protocol, without a token, or with two tokens", () => {
    expect(tokenFromProtocols(undefined, PROTOCOL, PREFIX)).toBeNull();
    expect(tokenFromProtocols(`${PREFIX}abc`, PROTOCOL, PREFIX)).toBeNull();
    expect(tokenFromProtocols(PROTOCOL, PROTOCOL, PREFIX)).toBeNull();
    expect(tokenFromProtocols(`${PROTOCOL}, ${PREFIX}`, PROTOCOL, PREFIX)).toBeNull();
    expect(tokenFromProtocols(`${PROTOCOL}, ${PREFIX}abc, ${PREFIX}def`, PROTOCOL, PREFIX)).toBeNull();
  });
});

describe("createEventHub", () => {
  it("refuses a protocol that could be taken for a token", () => {
    expect(() => createEventHub({ protocol: "test.token.v1", tokenProtocolPrefix: PREFIX })).toThrow(/protocol/);
    expect(() => createEventHub({ protocol: "", tokenProtocolPrefix: PREFIX })).toThrow(/protocol/);
  });

  it("sends each event to every client, selecting the protocol and never the token", async () => {
    const { hub, daemon } = await start();
    const first = await connect(daemon);
    const second = await connect(daemon);
    expect(first.socket.protocol).toBe(PROTOCOL);
    expect(hub.clientCount()).toBe(2);

    hub.publish({ sequence: 1 });
    hub.publish({ sequence: 2 });
    await expect.poll(() => first.received).toEqual([{ sequence: 1 }, { sequence: 2 }]);
    await expect.poll(() => second.received).toEqual([{ sequence: 1 }, { sequence: 2 }]);

    second.socket.close();
    await second.closed;
    await expect.poll(() => hub.clientCount()).toBe(1);
  });

  it("refuses an upgrade without the token, with a wrong token, or on another path", async () => {
    const { hub, daemon } = await start();
    expect(await refusal(open(daemon, [PROTOCOL]))).toBe(401);
    expect(await refusal(open(daemon, eventHubProtocols(PROTOCOL, PREFIX, "0".repeat(64))))).toBe(401);
    expect(await refusal(open(daemon, [`${PREFIX}${daemon.info.token}`]))).toBe(401);
    expect(await refusal(open(daemon, eventHubProtocols(PROTOCOL, PREFIX, daemon.info.token), {}, "/other"))).toBe(404);
    expect(hub.clientCount()).toBe(0);
  });

  it("lets a browser page in only from an allowed origin", async () => {
    const closed = await start();
    const own = daemonOrigin(closed.daemon.info);
    expect(await refusal(open(closed.daemon, eventHubProtocols(PROTOCOL, PREFIX, closed.daemon.info.token), { origin: own }))).toBe(403);

    const { daemon } = await start({ allowOwnOrigin: true });
    const client = await connect(daemon, { origin: daemonOrigin(daemon.info) });
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
    expect(await refusal(open(daemon, eventHubProtocols(PROTOCOL, PREFIX, daemon.info.token), { origin: "http://foreign.example" }))).toBe(403);
  });

  it("refuses the daemon's own origin without the token, and lets it in with it", async () => {
    const { hub, daemon } = await start({ allowOwnOrigin: true });
    // A browser sends Origin on a WebSocket handshake; any other program can send it too.
    const origin = daemonOrigin(daemon.info);
    expect(await refusal(open(daemon, [PROTOCOL], { origin }))).toBe(401);
    expect(await refusal(open(daemon, [PROTOCOL], { origin, "sec-fetch-site": "same-origin" }))).toBe(401);
    expect(await refusal(open(daemon, eventHubProtocols(PROTOCOL, PREFIX, "0".repeat(64)), { origin }))).toBe(401);
    expect(hub.clientCount()).toBe(0);
    await connect(daemon, { origin });
    expect(hub.clientCount()).toBe(1);
  });

  it("disconnects the clients an event is too large for, and keeps serving new ones", async () => {
    const { hub, daemon } = await start({ maxBufferedBytes: 64 * KIB });
    const client = await connect(daemon);
    hub.publish({ sequence: 1, pad: "x".repeat(128 * KIB) });
    expect(await client.closed).toBe(1006);
    expect(client.received).toEqual([]);

    const next = await connect(daemon);
    hub.publish({ sequence: 2 });
    await expect.poll(() => next.received).toEqual([{ sequence: 2 }]);
  });

  it("drops a client that stops answering pings", async () => {
    const { hub, daemon } = await start({ heartbeatMs: 40 });
    const healthy = await connect(daemon);
    const silent = await connect(daemon);
    // Stops the client's automatic pong.
    silent.socket.pause();
    await expect.poll(() => hub.clientCount()).toBe(1);
    silent.socket.resume();
    expect(await silent.closed).toBe(1006);
    expect(healthy.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("closes its clients with 1001 when the daemon stops", async () => {
    const { hub, daemon } = await start();
    const client = await connect(daemon);
    await daemon.close();
    expect(await client.closed).toBe(1001);
    expect(hub.clientCount()).toBe(0);
    await hub.close();
  });
});
