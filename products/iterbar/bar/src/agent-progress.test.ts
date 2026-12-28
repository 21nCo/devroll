// @vitest-environment jsdom
import { feedbackEventKey, replyEventKey, SCHEMA_VERSION, type Feedback } from "@iterbar/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentProgress } from "./agent-progress.js";
import { mountIterbarBar } from "./element.js";

const createdAt = "2026-01-01T12:00:00.000Z";
const deliveredAt = "2026-01-01T12:03:00.000Z";
const now = Date.parse("2026-01-01T12:05:00.000Z");
const originalKey = feedbackEventKey("feedback-example");

function thread(overrides: Partial<Feedback> = {}): Feedback {
  return {
    schemaVersion: SCHEMA_VERSION, id: "feedback-example", kind: "comment", text: "Check the heading",
    pageUrl: location.href, activeVariants: [],
    target: { selector: "#target", textExcerpt: "Heading", sourceLocation: null, boundingBox: { x: 20, y: 50, width: 100, height: 40 } },
    screenshot: null, evidence: null, screenshotUnavailableReason: null,
    status: "open", replies: [], createdAt, updatedAt: createdAt, ...overrides,
  } as Feedback;
}

describe("agent progress labels", () => {
  it("identifies a sent thread and uses its creation time", () => {
    expect(agentProgress(thread(), true, now)).toMatchObject({
      kind: "sent", label: "Sent", detail: "Not seen yet, sent 5 min ago",
    });
  });

  it("uses only the original comment's receipt and supports an unnamed agent", () => {
    const reply = { deliveredAt, deliveredTo: "Other agent" };
    const delivery = { [replyEventKey("reply-example")]: reply };
    expect(agentProgress(thread({ delivery }), true, now)?.kind).toBe("sent");
    expect(agentProgress(thread({ delivery: { ...delivery, [originalKey]: { deliveredAt, deliveredTo: null } } }), true, now))
      .toMatchObject({ kind: "seen", detail: "Seen by an agent, 2 min ago" });
  });

  it.each([
    ["open", "Seen"], ["working", "Working"], ["needs-info", "Needs info"], ["done", "Done"], ["resolved", "Done"],
  ] as const)("shows the receipt with %s status", (status, label) => {
    const delivery = { [originalKey]: { deliveredAt, deliveredTo: "Claude Code", acknowledgedAt: deliveredAt } };
    expect(agentProgress(thread({ status, delivery }), false, now)).toMatchObject({
      label, detail: "Seen by Claude Code, 2 min ago",
    });
  });

  it("leaves archived and legacy threads alone", () => {
    expect(agentProgress(thread({ status: "archived" }), true, now)).toBeNull();
    expect(agentProgress(thread({ status: "working" }), false, now)).toBeNull();
  });
});

class FeedbackSocket extends EventTarget {
  static current: FeedbackSocket;

  constructor() {
    super();
    FeedbackSocket.current = this;
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }

  close(): void {}

  update(feedback: Feedback): void {
    const data = JSON.stringify({ schemaVersion: SCHEMA_VERSION, type: "feedback.updated", feedback });
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

function mount(first: Feedback, capabilityStatus: number) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.stubGlobal("WebSocket", FeedbackSocket);
  const fetch = vi.fn((url: string) => {
    const path = new URL(url).pathname;
    if (path === "/feedback") return Promise.resolve(Response.json({ schemaVersion: SCHEMA_VERSION, items: [first] }));
    const status = path === "/delivery/delivered" ? capabilityStatus : 404;
    return Promise.resolve(Response.json({ schemaVersion: SCHEMA_VERSION, error: { code: "invalid_request", message: "Unavailable method" } }, { status }));
  });
  vi.stubGlobal("fetch", fetch);
  const target = document.createElement("h1");
  target.id = "target";
  vi.spyOn(document.body, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
  vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 50, 100, 40));
  document.body.append(target);
  const bar = mountIterbarBar({ daemonUrl: "http://127.0.0.1:4517", token: "a".repeat(64) });
  const root = bar.shadowRoot!;
  return {
    badge: () => root.querySelector(".thread .badge")?.textContent,
    inbox: () => root.querySelector(".thread summary")?.textContent,
    pin: () => root.querySelector<HTMLButtonElement>("[data-role=pin]"),
    tooltip: () => root.querySelector<HTMLElement>(".pin-layer .tooltip"),
    fetch,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("agent progress in the mounted bar", () => {
  it("updates the inbox, pin and open tooltip from daemon events", async () => {
    const first = thread();
    const bar = mount(first, 405);
    await vi.waitFor(() => expect(bar.badge()).toBe("Sent"));
    expect(bar.fetch).toHaveBeenCalledWith("http://127.0.0.1:4517/delivery/delivered", expect.objectContaining({ method: "GET" }));
    expect(bar.inbox()).toContain("Not seen yet, sent 5 min ago");
    const button = bar.pin()!;
    expect(button.hidden).toBe(false);
    const originalGlyph = button.querySelector("path")?.getAttribute("d");
    expect(button.getAttribute("aria-label")).toBe("Open comment: Sent");
    vi.spyOn(button, "matches").mockReturnValue(true);
    button.dispatchEvent(new FocusEvent("focusin", { bubbles: true, composed: true }));
    expect(bar.tooltip()?.textContent).toContain("Not seen yet");

    const seen = { ...first, updatedAt: deliveredAt, delivery: { [originalKey]: { deliveredAt, deliveredTo: "Claude Code" } } };
    FeedbackSocket.current.update(seen);
    expect(bar.badge()).toBe("Seen");
    expect(bar.inbox()).toContain("Seen by Claude Code, 2 min ago");
    expect(bar.pin()).toBe(button);
    expect(button.getAttribute("aria-label")).toBe("Open comment: Seen");
    expect(button.querySelector("path")?.getAttribute("d")).not.toBe(originalGlyph);
    expect(bar.tooltip()?.textContent).toContain("Seen by Claude Code, 2 min ago");

    FeedbackSocket.current.update({ ...seen, status: "working", updatedAt: "2026-01-01T12:04:00.000Z" });
    expect(bar.badge()).toBe("Working");
    expect(button.getAttribute("aria-label")).toBe("Open comment: Working");
    FeedbackSocket.current.update({ ...seen, status: "needs-info", updatedAt: "2026-01-01T12:04:30.000Z" });
    expect(bar.badge()).toBe("Needs info");
    expect(button.getAttribute("aria-label")).toBe("Open comment: Needs info");
    FeedbackSocket.current.update({ ...seen, status: "done", updatedAt: "2026-01-01T12:05:00.000Z" });
    expect(bar.badge()).toBe("Done");
    expect(bar.pin()).toBeNull();
  });

  it("keeps the old inbox status and pin label when the daemon lacks delivery support", async () => {
    const bar = mount(thread({ status: "working" }), 404);
    await vi.waitFor(() => expect(bar.badge()).toBe("In progress"));
    expect(bar.inbox()).not.toContain("Not seen yet");
    expect(bar.pin()?.getAttribute("aria-label")).toBe("Open comment");
    expect(bar.pin()?.title).toBe("Open comment");
  });
});
