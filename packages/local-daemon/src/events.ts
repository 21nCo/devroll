import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { LocalDaemonInfo, StartLocalDaemonOptions } from "./daemon.js";

const DEFAULT_PATH = "/events";
const DEFAULT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_CLIENT_MESSAGE_BYTES = 1024 * 1024;
const DEFAULT_HEARTBEAT_MS = 30_000;

/** How long clients get to answer the closing handshake on shutdown before their sockets are dropped. */
const CLOSE_GRACE_MS = 1000;

/** WebSocket close code for a server going away. */
const GOING_AWAY = 1001;

export interface EventHubOptions {
  /** The subprotocol every client must offer, and the one the hub selects, such as `designplane.v1`. */
  readonly protocol: string;
  /** A client offers the daemon token as a second subprotocol: this prefix followed by the token. */
  readonly tokenProtocolPrefix: string;
  /** The only path that upgrades. Defaults to `/events`. */
  readonly path?: string;
  /** Most bytes buffered for one client; a client an event would take past it is disconnected. Defaults to 8 MiB. */
  readonly maxBufferedBytes?: number;
  /** Largest message a client may send. Defaults to 1 MiB. */
  readonly maxClientMessageBytes?: number;
  /** How often clients are pinged; one that has not answered the previous ping is dropped. 0 turns pings off. */
  readonly heartbeatMs?: number;
  /** Called with each accepted client, to listen for what it sends. Its messages are ignored otherwise. */
  readonly onClient?: (client: WebSocket, request: IncomingMessage) => void;
}

export interface EventHub<Event> {
  /** Give this to `startLocalDaemon` as `upgrade`. */
  readonly upgrade: NonNullable<StartLocalDaemonOptions<unknown, LocalDaemonInfo>["upgrade"]>;
  /** Sends an event, as JSON, to every connected client. */
  publish(event: Event): void;
  clientCount(): number;
  /** Closes every client with 1001 (going away), dropping those that do not finish the handshake in time. */
  close(): Promise<void>;
}

/** Subprotocols a client offers: `new WebSocket(url, eventHubProtocols(protocol, prefix, token))`. */
export function eventHubProtocols(protocol: string, tokenProtocolPrefix: string, token: string): [string, string] {
  return [protocol, `${tokenProtocolPrefix}${token}`];
}

/**
 * The token from a `Sec-WebSocket-Protocol` request header, or `null` unless the header offers `protocol` and
 * exactly one token protocol.
 */
export function tokenFromProtocols(header: string | null | undefined, protocol: string, tokenProtocolPrefix: string): string | null {
  const offered = (header ?? "").split(",").map((value) => value.trim());
  if (!offered.includes(protocol)) return null;
  const tokens = offered.filter((value) => value.startsWith(tokenProtocolPrefix));
  const token = tokens.length === 1 ? tokens[0]?.slice(tokenProtocolPrefix.length) : undefined;
  return token ? token : null;
}

/**
 * A WebSocket hub that pushes daemon events to browser and tool clients. The daemon authorizes the upgrade (Host,
 * token, Origin) before the hub sees it; the token protocol a client offers is never echoed back.
 */
export function createEventHub<Event>(options: EventHubOptions): EventHub<Event> {
  const { protocol, tokenProtocolPrefix } = options;
  if (protocol === "" || tokenProtocolPrefix === "" || protocol.startsWith(tokenProtocolPrefix)) {
    throw new Error("An event hub needs a protocol and a token protocol prefix that the protocol does not start with");
  }
  const path = options.path ?? DEFAULT_PATH;
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const server = new WebSocketServer({
    noServer: true,
    clientTracking: true,
    perMessageDeflate: false,
    maxPayload: options.maxClientMessageBytes ?? DEFAULT_MAX_CLIENT_MESSAGE_BYTES,
    handleProtocols: (protocols) => (protocols.has(protocol) ? protocol : false),
  });
  /** Clients that have answered the latest ping, or connected since. */
  const alive = new WeakSet<WebSocket>();
  let closing: Promise<void> | undefined;

  const heartbeat = heartbeatMs > 0
    ? setInterval(() => {
        for (const client of server.clients) {
          if (!alive.has(client)) {
            client.terminate();
            continue;
          }
          alive.delete(client);
          if (client.readyState === WebSocket.OPEN) client.ping();
        }
      }, heartbeatMs)
    : undefined;
  heartbeat?.unref();

  return {
    upgrade: {
      readToken: (request) => tokenFromProtocols(request.headers["sec-websocket-protocol"], protocol, tokenProtocolPrefix),
      accept(request: IncomingMessage, url: URL, socket: Duplex, head: Buffer): boolean {
        if (url.pathname !== path || request.method !== "GET") return false;
        server.handleUpgrade(request, socket, head, (client) => {
          alive.add(client);
          client.on("pong", () => alive.add(client));
          client.on("error", () => client.terminate());
          client.on("message", () => undefined);
          options.onClient?.(client, request);
        });
        return true;
      },
      close,
    },
    publish(event) {
      const data = JSON.stringify(event);
      const bytes = Buffer.byteLength(data);
      for (const client of server.clients) {
        if (client.readyState !== WebSocket.OPEN) continue;
        // A dropped client connects again and reads the current state over HTTP.
        if (client.bufferedAmount + bytes > maxBufferedBytes) {
          client.terminate();
          continue;
        }
        client.send(data);
      }
    },
    clientCount: () => [...server.clients].filter((client) => client.readyState === WebSocket.OPEN).length,
    close,
  };

  function close(): Promise<void> {
    closing ??= shutDown();
    return closing;
  }

  async function shutDown(): Promise<void> {
    clearInterval(heartbeat);
    const leaving = [...server.clients].filter((client) => client.readyState !== WebSocket.CLOSED).map((client) => {
      const gone = once(client, "close");
      const drop = setTimeout(() => client.terminate(), CLOSE_GRACE_MS);
      client.close(GOING_AWAY, "The daemon is shutting down");
      return gone.finally(() => clearTimeout(drop));
    });
    // A client that fails instead of closing is terminated by its error listener.
    await Promise.allSettled(leaving);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
