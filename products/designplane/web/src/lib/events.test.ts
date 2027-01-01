import { WS_TOKEN_PROTOCOL_PREFIX } from "@designplane/core";
import { describe, expect, it, vi } from "vitest";
import { backoffDelay, createEventStream, eventsUrl, type SocketLike } from "./events";

class FakeSocket implements SocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  closed = false;
  readonly url: string;
  readonly protocols: string[];

  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
  }

  close() {
    this.closed = true;
  }
}

function setup(proven?: () => Promise<boolean>) {
  const sockets: FakeSocket[] = [];
  const timers: { callback: () => void; ms: number; cleared: boolean }[] = [];
  const stream = createEventStream({
    url: "ws://127.0.0.1:4310/events",
    key: "test-page-key",
    ...(proven ? { proven } : {}),
    createSocket: (url, protocols) => {
      const socket = new FakeSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => { (handle as { cleared: boolean }).cleared = true; },
    initialDelayMs: 500,
    maxDelayMs: 4000,
  });
  const latest = () => sockets.at(-1)!;
  const fire = () => {
    const timer = timers.filter(({ cleared }) => !cleared).at(-1)!;
    timer.cleared = true;
    timer.callback();
  };
  return { stream, sockets, timers, latest, fire };
}

describe("eventsUrl", () => {
  it("turns the page origin into the socket URL", () => {
    expect(eventsUrl("http://127.0.0.1:4310")).toBe("ws://127.0.0.1:4310/events");
    expect(eventsUrl("https://localhost:4310/")).toBe("wss://localhost:4310/events");
  });
});

describe("backoffDelay", () => {
  it("doubles up to the cap", () => {
    expect([0, 1, 2, 3, 4, 9].map((attempt) => backoffDelay(attempt, 500, 4000))).toEqual([500, 1000, 2000, 4000, 4000, 4000]);
  });
});

describe("createEventStream", () => {
  it("connects with the protocol and the key, which is not in the address", () => {
    const { stream, latest } = setup();
    expect(stream.status).toBe("closed");
    stream.start();
    expect(stream.status).toBe("connecting");
    expect(latest().url).toBe("ws://127.0.0.1:4310/events");
    expect(latest().protocols).toEqual(["designplane.v1", `${WS_TOKEN_PROTOCOL_PREFIX}test-page-key`]);
    latest().onopen?.({});
    expect(stream.status).toBe("open");
  });

  it("hands every JSON object to every listener and ignores anything else", () => {
    const { stream, latest } = setup();
    const first = vi.fn();
    const second = vi.fn();
    stream.subscribe(first);
    const stop = stream.subscribe(second);
    stream.start();
    latest().onopen?.({});
    latest().onmessage?.({ data: JSON.stringify({ type: "frames.changed", frames: [] }) });
    latest().onmessage?.({ data: "not json" });
    latest().onmessage?.({ data: "42" });
    latest().onmessage?.({ data: new ArrayBuffer(4) });
    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith({ type: "frames.changed", frames: [] });
    stop();
    latest().onmessage?.({ data: JSON.stringify({ type: "thread.deleted", threadId: "thread-1" }) });
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("reconnects with a growing delay and resets it once connected", () => {
    const { stream, sockets, timers, latest, fire } = setup();
    stream.start();
    latest().onclose?.({});
    expect(stream.status).toBe("reconnecting");
    expect(timers.at(-1)?.ms).toBe(500);
    fire();
    expect(sockets).toHaveLength(2);
    latest().onclose?.({});
    expect(timers.at(-1)?.ms).toBe(1000);
    fire();
    latest().onclose?.({});
    expect(timers.at(-1)?.ms).toBe(2000);
    fire();
    latest().onopen?.({});
    expect(stream.status).toBe("open");
    latest().onclose?.({});
    expect(timers.at(-1)?.ms).toBe(500);
  });

  it("asks for a refetch when it connects again, but not on the first connection", () => {
    const { stream, latest, fire } = setup();
    const refetch = vi.fn();
    stream.onReconnect(refetch);
    stream.start();
    latest().onopen?.({});
    expect(refetch).not.toHaveBeenCalled();
    latest().onclose?.({});
    fire();
    latest().onopen?.({});
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("reports each status change", () => {
    const { stream, latest } = setup();
    const statuses: string[] = [];
    stream.onStatus((status) => statuses.push(status));
    stream.start();
    latest().onopen?.({});
    latest().onclose?.({});
    stream.close();
    expect(statuses).toEqual(["connecting", "open", "reconnecting", "closed"]);
  });

  it("retries when the socket cannot even be created", () => {
    const timers: (() => void)[] = [];
    let attempts = 0;
    const stream = createEventStream({ key: "test-page-key",
      url: "ws://127.0.0.1:1/events",
      createSocket: () => {
        attempts += 1;
        throw new Error("refused");
      },
      setTimer: (callback) => timers.push(callback),
      clearTimer: () => undefined,
    });
    stream.start();
    expect(stream.status).toBe("reconnecting");
    timers.shift()?.();
    expect(attempts).toBe(2);
  });

  it("stops for good when closed: no reconnect, and a late event from the old socket is ignored", () => {
    const { stream, sockets, timers, latest } = setup();
    const listener = vi.fn();
    stream.subscribe(listener);
    stream.start();
    const socket = latest();
    socket.onopen?.({});
    stream.close();
    expect(socket.closed).toBe(true);
    socket.onmessage?.({ data: JSON.stringify({ type: "frames.changed", frames: [] }) });
    socket.onclose?.({});
    expect(listener).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    expect(timers.filter(({ cleared }) => !cleared)).toHaveLength(0);
    expect(stream.status).toBe("closed");
  });

  it("cancels a pending reconnect when closed while waiting", () => {
    const { stream, sockets, timers, latest } = setup();
    stream.start();
    latest().onclose?.({});
    stream.close();
    expect(timers.at(-1)?.cleared).toBe(true);
    expect(sockets).toHaveLength(1);
  });

  it("offers the key again only to a server that proved it holds it, and stops after a few that did not", async () => {
    const proven = vi.fn(async () => true);
    const { stream, latest, fire, sockets, timers } = setup(proven);
    stream.start();
    latest().onopen?.({});
    expect(proven).not.toHaveBeenCalled();
    latest().onclose?.({});
    fire();
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    latest().onopen?.({});
    expect(stream.status).toBe("open");

    proven.mockResolvedValue(false);
    latest().onclose?.({});
    for (let asked = 1; asked <= 3; asked += 1) {
      const waiting = timers.length;
      fire();
      await vi.waitFor(() => expect(timers).toHaveLength(waiting + 1));
      expect(stream.status).toBe("reconnecting");
    }
    fire();
    await vi.waitFor(() => expect(stream.status).toBe("refused"));
    expect(sockets).toHaveLength(2);
    expect(timers.filter(({ cleared }) => !cleared)).toHaveLength(0);
  });

  it("does not connect when it was closed while the server was asked", async () => {
    let answer: (proven: boolean) => void = () => undefined;
    const { stream, latest, fire, sockets } = setup(() => new Promise((resolve) => { answer = resolve; }));
    stream.start();
    latest().onclose?.({});
    fire();
    stream.close();
    answer(true);
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    expect(stream.status).toBe("closed");
  });
});
