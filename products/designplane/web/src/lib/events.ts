/** The daemon's event socket: one connection for the page, fanned out to every listener, reconnecting on its own. */
import { designplaneEndpoints, WS_PROTOCOL, WS_TOKEN_PROTOCOL_PREFIX } from "@designplane/core";

export type EventStreamStatus = "connecting" | "open" | "reconnecting" | "refused" | "closed";

export interface SocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(): void;
}

/** A daemon that stopped never comes back to its address, so only a short interruption is waited out. */
const MAX_UNPROVEN = 4;

export interface EventStreamOptions {
  url: string;
  /** The daemon's key. A browser's socket cannot send a header, so it goes as a subprotocol, which stays out of the URL. */
  key: string;
  /** Asked before each new connection: whether the daemon of this key answers there. After a few times no, the attempts end. */
  proven?: () => Promise<boolean>;
  createSocket?: (url: string, protocols: string[]) => SocketLike;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** First delay; doubles after every failed attempt up to `maxDelayMs`. */
  initialDelayMs?: number;
  maxDelayMs?: number;
}

export interface EventStream {
  readonly status: EventStreamStatus;
  /** Every parsed JSON object the daemon sends. Returns unsubscribe. */
  subscribe(listener: (event: unknown) => void): () => void;
  onStatus(listener: (status: EventStreamStatus) => void): () => void;
  /** Called each time the socket opens again after a drop: events were missed, so read the state again. */
  onReconnect(listener: () => void): () => void;
  start(): void;
  close(): void;
}

/** The socket URL for a page origin: `http://host` becomes `ws://host/events`. */
export function eventsUrl(origin: string): string {
  return `${origin.replace(/^http/, "ws").replace(/\/+$/, "")}${designplaneEndpoints.events.path}`;
}

export function backoffDelay(attempt: number, initialDelayMs: number, maxDelayMs: number): number {
  return Math.min(maxDelayMs, initialDelayMs * 2 ** Math.max(0, attempt));
}

export function createEventStream(options: EventStreamOptions): EventStream {
  const {
    url,
    createSocket = (target, protocols) => new WebSocket(target, protocols) as unknown as SocketLike,
    setTimer = (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimer = (handle) => globalThis.clearTimeout(handle as number),
    initialDelayMs = 500,
    maxDelayMs = 10_000,
  } = options;

  const listeners = new Set<(event: unknown) => void>();
  const statusListeners = new Set<(status: EventStreamStatus) => void>();
  const reconnectListeners = new Set<() => void>();
  let status: EventStreamStatus = "closed";
  let socket: SocketLike | null = null;
  let timer: unknown = null;
  let attempt = 0;
  let openedBefore = false;
  let stopped = true;

  const setStatus = (next: EventStreamStatus) => {
    if (next === status) return;
    status = next;
    for (const listener of [...statusListeners]) listener(status);
  };

  const scheduleReconnect = () => {
    if (stopped || timer !== null) return;
    setStatus("reconnecting");
    timer = setTimer(() => {
      timer = null;
      void reconnect();
    }, backoffDelay(attempt, initialDelayMs, maxDelayMs));
    attempt += 1;
  };

  async function reconnect(): Promise<void> {
    if (!options.proven || await options.proven()) return connect();
    if (stopped || attempt < MAX_UNPROVEN) return scheduleReconnect();
    stream.close();
    setStatus("refused");
  }

  function connect(): void {
    if (stopped) return;
    let current: SocketLike;
    try {
      current = createSocket(url, [WS_PROTOCOL, `${WS_TOKEN_PROTOCOL_PREFIX}${options.key}`]);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = current;
    current.onopen = () => {
      if (socket !== current) return;
      attempt = 0;
      setStatus("open");
      if (openedBefore) for (const listener of [...reconnectListeners]) listener();
      openedBefore = true;
    };
    current.onmessage = (message) => {
      if (socket !== current || typeof message.data !== "string") return;
      let event: unknown;
      try {
        event = JSON.parse(message.data);
      } catch {
        return;
      }
      if (typeof event !== "object" || event === null) return;
      for (const listener of [...listeners]) listener(event);
    };
    current.onerror = () => undefined;
    current.onclose = () => {
      if (socket !== current) return;
      socket = null;
      scheduleReconnect();
    };
  }

  const add = <T>(set: Set<T>, listener: T) => {
    set.add(listener);
    return () => void set.delete(listener);
  };

  const stream: EventStream = {
    get status() {
      return status;
    },
    subscribe: (listener) => add(listeners, listener),
    onStatus: (listener) => add(statusListeners, listener),
    onReconnect: (listener) => add(reconnectListeners, listener),
    start() {
      if (!stopped) return;
      stopped = false;
      setStatus("connecting");
      connect();
    },
    close() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
      const current = socket;
      socket = null;
      current?.close();
      setStatus("closed");
    },
  };
  return stream;
}
