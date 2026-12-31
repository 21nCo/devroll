import { describe, expect, it, vi } from "vitest";
import { followScreenLinks, readScreenLink } from "./navigate";

const ORIGIN = "http://localhost:5173";
const link = { dp: 1, nonce: "nonce-1", type: "navigate", screen: "pricing", path: "/pricing?plan=pro#faq" };

describe("readScreenLink", () => {
  it("reads a link to another screen that carries the tile's nonce", () => {
    expect(readScreenLink(link, "nonce-1")).toEqual({ type: "navigate", screen: "pricing", path: "/pricing?plan=pro#faq" });
  });

  it("reads nothing from any other message", () => {
    expect(readScreenLink(link, "nonce-2")).toBeNull();
    expect(readScreenLink({ ...link, dp: 2 }, "nonce-1")).toBeNull();
    expect(readScreenLink({ ...link, screen: "../etc" }, "nonce-1")).toBeNull();
    expect(readScreenLink({ ...link, path: 7 }, "nonce-1")).toBeNull();
    expect(readScreenLink({ dp: 1, nonce: "nonce-1", type: "ready" }, "nonce-1")).toBeNull();
    for (const data of [null, undefined, "navigate", 7]) expect(readScreenLink(data, "nonce-1")).toBeNull();
  });
});

describe("followScreenLinks", () => {
  function listening() {
    const listeners = new Set<(event: MessageEvent) => void>();
    const target = {
      addEventListener: (_type: string, listener: unknown) => void listeners.add(listener as (event: MessageEvent) => void),
      removeEventListener: (_type: string, listener: unknown) => void listeners.delete(listener as (event: MessageEvent) => void),
    } as unknown as Pick<Window, "addEventListener" | "removeEventListener">;
    const page = {} as Window;
    const onLink = vi.fn();
    const stop = followScreenLinks({ contentWindow: page }, ORIGIN, "nonce-1", onLink, target);
    const post = (event: Partial<MessageEvent>) => {
      for (const listener of listeners) listener({ origin: ORIGIN, source: page, data: link, ...event } as MessageEvent);
    };
    return { onLink, stop, post, count: () => listeners.size };
  }

  it("tells of a link the tile's own page reports", () => {
    const { onLink, post } = listening();
    post({});
    expect(onLink).toHaveBeenCalledExactlyOnceWith({ type: "navigate", screen: "pricing", path: "/pricing?plan=pro#faq" });
  });

  it("ignores another window, another origin and another nonce, and stops when asked", () => {
    const { onLink, post, stop, count } = listening();
    post({ source: {} as Window });
    post({ source: null });
    post({ origin: "http://localhost:9999" });
    post({ data: { ...link, nonce: "other" } });
    expect(onLink).not.toHaveBeenCalled();
    stop();
    expect(count()).toBe(0);
  });
});
