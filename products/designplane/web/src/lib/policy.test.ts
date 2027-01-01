import { describe, expect, it, vi } from "vitest";
import { reloadWhenFramingIsBlocked } from "./policy";

function setup(origin: string | null = "http://localhost:5173", unsent = false) {
  const target = new EventTarget();
  const stored = new Map<string, string>();
  const reload = vi.fn();
  let time = 100_000;
  const offer = vi.fn();
  const stop = reloadWhenFramingIsBlocked(() => origin, {
    target: target as unknown as Document,
    storage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => void stored.set(key, value) },
    reload,
    hasUnsent: () => unsent,
    offer,
    now: () => time,
  });
  const violate = (effectiveDirective: string, blockedURI: string) => target.dispatchEvent(Object.assign(new Event("securitypolicyviolation"), { effectiveDirective, blockedURI }));
  return { reload, offer, stop, violate, wait: (ms: number) => { time += ms; } };
}

describe("a canvas loaded before its dev server registered", () => {
  it("reloads once when framing the dev server is blocked", () => {
    const { reload, violate, wait } = setup();
    violate("frame-src", "http://localhost:5173/__designplane/frame/landing/hero");
    violate("frame-src", "http://localhost:5173");
    expect(reload).toHaveBeenCalledTimes(1);
    // Still blocked right after the reload: not again, so the page cannot reload forever.
    wait(5000);
    violate("frame-src", "http://localhost:5173");
    expect(reload).toHaveBeenCalledTimes(1);
    wait(20_000);
    violate("frame-src", "http://localhost:5173");
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("offers the reload instead while a text is unsent", () => {
    const { reload, offer, violate } = setup("http://localhost:5173", true);
    violate("frame-src", "http://localhost:5173");
    expect(reload).not.toHaveBeenCalled();
    expect(offer).toHaveBeenCalledTimes(1);
  });

  it("leaves other violations alone", () => {
    const { reload, violate, stop } = setup();
    violate("frame-src", "https://elsewhere.example/");
    violate("script-src", "http://localhost:5173/x.js");
    violate("frame-src", "not a url");
    expect(reload).not.toHaveBeenCalled();
    stop();
    violate("frame-src", "http://localhost:5173/");
    expect(reload).not.toHaveBeenCalled();
    const none = setup(null);
    none.violate("frame-src", "http://localhost:5173/");
    expect(none.reload).not.toHaveBeenCalled();
  });
});
