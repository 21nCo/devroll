// @vitest-environment jsdom
import { SCHEMA_VERSION, type Announcement } from "@iterbar/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountIterbarBar, type IterbarBarElement } from "./element.js";

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const TOKEN = "0".repeat(64);

/** The daemon's event socket, opened, fed and closed by hand. */
class FakeSocket extends EventTarget {
  static instances: FakeSocket[] = [];
  constructor(readonly url: string) {
    super();
    FakeSocket.instances.push(this);
  }
  send(): void {}
  close(): void {
    this.dispatchEvent(new Event("close"));
  }
  open(): void {
    this.dispatchEvent(new Event("open"));
  }
  announce(announcement: Announcement | null): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ schemaVersion: SCHEMA_VERSION, type: "update.announced", announcement }) }));
  }
}

/** An announcement made now, which expires `seconds` later. */
function announcement(note: string, seconds = 60): Announcement {
  return { note, announcedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1000 * seconds).toISOString() };
}

describe("the Update coming notice", () => {
  let bar: IterbarBarElement;
  /** What `GET /announcement` answers. */
  let current: Announcement | null;
  /** While set, `GET /announcement` waits for it; its answer is the one from when it was asked. */
  let held: Promise<void> | null;
  let status: number;

  const notices = () => [...bar.shadowRoot!.querySelectorAll<HTMLElement>("[data-role=update-coming]")].map((notice) => notice.textContent);
  const noticeAnnouncer = () => bar.shadowRoot!.querySelector("[data-role=announce-update]")!;
  const socket = () => FakeSocket.instances.at(-1)!;
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const mount = (port = 4555) => {
    bar = mountIterbarBar({ daemonUrl: `http://127.0.0.1:${port}`, token: TOKEN });
  };
  const connect = async () => {
    mount();
    socket().open();
    await settle();
  };
  /** Loads the page again in the same tab: a new bar, with the tab's storage. */
  const reload = async () => {
    document.body.replaceChildren();
    vi.spyOn(performance, "timeOrigin", "get").mockReturnValue(performance.timeOrigin + 1000);
    await connect();
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date"] });
    localStorage.clear();
    sessionStorage.clear();
    FakeSocket.instances = [];
    current = null;
    held = null;
    status = 200;
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("CSS", { escape: String });
    vi.stubGlobal("fetch", async (url: string) => {
      const { pathname } = new URL(url);
      if (pathname === "/feedback") return Response.json({ schemaVersion: SCHEMA_VERSION, items: [] });
      if (pathname !== "/announcement") return new Response(null, { status: 404 });
      const answer = { schemaVersion: SCHEMA_VERSION, announcement: current };
      await held;
      return Response.json(status === 200 ? answer : {}, { status });
    });
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows an announcement as it arrives, also while collapsed, and tells screen readers", async () => {
    await connect();
    expect(notices()).toEqual([]);
    socket().announce(announcement("switching branches"));
    expect(notices()).toEqual(["Update coming: switching branches"]);
    expect(bar.expanded).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    const announcer = noticeAnnouncer();
    expect(announcer.textContent).toBe("Update coming: switching branches");
    expect(announcer.getAttribute("aria-live")).toBe("polite");
  });

  it("shows the note as text, never as HTML", async () => {
    await connect();
    const note = '<img src="x" onerror="alert(1)"> & <b>bold</b>';
    socket().announce(announcement(note));
    expect(notices()).toEqual([`Update coming: ${note}`]);
    expect(bar.shadowRoot!.querySelector("[data-role=update-coming]")!.childElementCount).toBe(0);
  });

  it("goes away when the agent clears it, and a newer announcement replaces it", async () => {
    await connect();
    socket().announce(announcement("first", 40));
    await vi.advanceTimersByTimeAsync(30_000);
    socket().announce(announcement("second", 40));
    expect(notices()).toEqual(["Update coming: second"]);
    // Past the first one's expiry.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(notices()).toEqual(["Update coming: second"]);
    socket().announce(null);
    expect(notices()).toEqual([]);
    expect(noticeAnnouncer().textContent).toBe("");
  });

  it("clears a withdrawn notice immediately without clearing another toolbar announcement", async () => {
    await connect();
    const logo = bar.shadowRoot!.querySelector("[data-role=logo]")!;
    logo.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    const generalAnnouncer = bar.shadowRoot!.querySelector("[data-role=announce]")!;
    expect(generalAnnouncer.textContent).toMatch(/^Toolbar moved/);
    socket().announce(announcement("starting an update"));
    socket().announce(null);
    expect(noticeAnnouncer().textContent).toBe("");
    await vi.advanceTimersByTimeAsync(50);
    expect(noticeAnnouncer().textContent).toBe("");
    expect(generalAnnouncer.textContent).toMatch(/^Toolbar moved/);
  });

  it("expires on its own, also while the daemon is unreachable", async () => {
    await connect();
    socket().announce(announcement("restarting the dev server", 60));
    socket().close();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(notices()).toEqual(["Update coming: restarting the dev server"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(notices()).toEqual([]);
    expect(noticeAnnouncer().textContent).toBe("");
  });

  it("shows the current announcement to a bar that connects later, for the time it has left", async () => {
    current = announcement("installing packages", 60);
    await vi.advanceTimersByTimeAsync(20_000);
    await connect();
    expect(notices()).toEqual(["Update coming: installing packages"]);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(notices()).toEqual([]);
  });

  it("does not come back when the page loads again, while a new announcement still shows", async () => {
    await connect();
    current = announcement("switching branches");
    socket().announce(current);
    await reload();
    expect(notices()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    socket().announce(announcement("switching branches"));
    expect(notices()).toEqual(["Update coming: switching branches"]);
  });

  it("stays through a reconnect in the same page load, and goes when the daemon has none any more", async () => {
    await connect();
    current = announcement("restarting the dev server");
    socket().announce(current);
    const reconnect = async () => {
      const lost = socket();
      lost.close();
      await vi.advanceTimersByTimeAsync(2000);
      expect(socket()).not.toBe(lost);
      socket().open();
      await settle();
    };
    await reconnect();
    expect(notices()).toEqual(["Update coming: restarting the dev server"]);
    current = null;
    await reconnect();
    expect(notices()).toEqual([]);
  });

  it("keeps an event's news over an earlier read that is answered after it", async () => {
    let answer = (): void => {};
    held = new Promise((resolve) => {
      answer = resolve;
    });
    current = announcement("old");
    await connect();
    socket().announce(null);
    answer();
    await settle();
    expect(notices()).toEqual([]);
  });

  it("shows nothing for a daemon without announcements, and drops the notice with the daemon it came from", async () => {
    status = 404;
    await connect();
    expect(notices()).toEqual([]);
    expect(bar.shadowRoot!.querySelector("[data-role=status]")!.textContent).toBe("Connected");
    socket().announce(announcement("switching branches"));
    expect(notices()).toHaveLength(1);
    mount(4556);
    await settle();
    expect(notices()).toEqual([]);
  });
});
