// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { UpdateNotice } from "./update-notice.js";

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps reload dismissals independent for same-origin previews with different daemons", () => {
  const now = Date.now();
  const first = { note: "first daemon", announcedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60_000).toISOString() };
  const second = { ...first, note: "second daemon", announcedAt: new Date(now).toISOString() };
  let preview = "outer";
  vi.stubGlobal("navigation", { entries: () => [{ key: preview }] });
  const load = vi.spyOn(performance, "timeOrigin", "get");
  const outer = { daemonUrl: "http://127.0.0.1:4555", announcement: first };
  const child = { daemonUrl: "http://127.0.0.1:4556", announcement: second };

  const showText = (update: typeof outer) => {
    const notice = new UpdateNotice(() => {});
    notice.update(update);
    const text = notice.element.textContent;
    notice.update(null);
    return text;
  };

  load.mockReturnValue(1000);
  expect(showText(outer)).toBe("Update coming: first daemon");
  preview = "child";
  load.mockReturnValue(2000);
  expect(showText(child)).toBe("Update coming: second daemon");

  preview = "outer";
  load.mockReturnValue(3000);
  expect(showText(outer)).toBe("");
  // The same preview can switch daemons without sharing their dismissal, even if their timestamps match.
  expect(showText({ ...child, announcement: { ...second, announcedAt: first.announcedAt } })).toBe("Update coming: second daemon");
  preview = "child";
  load.mockReturnValue(4000);
  expect(showText(child)).toBe("");
});
