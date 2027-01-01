import { describe, expect, it, vi } from "vitest";
import { followPageInput } from "./page-input";

const ORIGIN = "http://localhost:5173";
const press = { dp: 1, nonce: "nonce-1", type: "press" };

function listening() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const target = {
    addEventListener: (_type: string, listener: unknown) => void listeners.add(listener as (event: MessageEvent) => void),
    removeEventListener: (_type: string, listener: unknown) => void listeners.delete(listener as (event: MessageEvent) => void),
  } as unknown as Pick<Window, "addEventListener" | "removeEventListener">;
  const page = {} as Window;
  const iframe: { contentWindow: Window | null } = { contentWindow: page };
  const onInput = vi.fn();
  const stop = followPageInput(iframe, ORIGIN, "nonce-1", onInput, target);
  const post = (event: Partial<MessageEvent> = {}) => {
    for (const listener of [...listeners]) listener({ origin: ORIGIN, source: page, data: press, ...event } as MessageEvent);
  };
  return { iframe, onInput, stop, post, count: () => listeners.size };
}

describe("followPageInput", () => {
  it("passes on what the canvas's own page sends", () => {
    const { onInput, post } = listening();
    post();
    post({ data: { dp: 1, nonce: "nonce-1", type: "link", path: "/pricing" } });
    expect(onInput.mock.calls).toEqual([[{ type: "press" }], [{ type: "link", path: "/pricing" }]]);
  });

  it("does nothing for a foreign page: another window, another origin or another page's nonce", () => {
    const { onInput, post } = listening();
    post({ source: {} as Window });
    post({ source: null });
    for (const origin of ["http://localhost:9999", "https://localhost:5173", "http://127.0.0.1:5173", "null", ""]) post({ origin });
    post({ data: { ...press, nonce: "nonce-2" } });
    expect(onInput).not.toHaveBeenCalled();
  });

  it("does nothing for a made-up message or a right one with a wrong field", () => {
    const { onInput, post } = listening();
    for (const body of [{ type: "drag" }, { type: "space", held: "yes" }, { type: "link", path: "//example.com" }, { type: "wheel", x: "1", y: 2, deltaX: 0, deltaY: 9, zoom: false }]) {
      post({ data: { dp: 1, nonce: "nonce-1", ...body } });
    }
    post({ data: null });
    post({ data: "press" });
    expect(onInput).not.toHaveBeenCalled();
  });

  it("does nothing once the page was closed, by the canvas or with its iframe", () => {
    const closed = listening();
    closed.iframe.contentWindow = null;
    closed.post();
    closed.post({ source: null });
    expect(closed.onInput).not.toHaveBeenCalled();

    const stopped = listening();
    stopped.stop();
    stopped.post();
    expect(stopped.onInput).not.toHaveBeenCalled();
    expect(stopped.count()).toBe(0);
  });
});
