// @vitest-environment jsdom
import { feedbackEventKey, replyEventKey, SCHEMA_VERSION, type Feedback } from "@iterbar/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentProgress } from "./agent-progress.js";
import { mountIterbarBar } from "./element.js";

const createdAt = "2026-01-01T12:00:00.000Z";
const deliveredAt = "2026-01-01T12:03:00.000Z";
const now = Date.parse("2026-01-01T12:05:00.000Z");
const originalKey = feedbackEventKey("feedback-example");

const initialUrl = location.href;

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
      .toMatchObject({ kind: "seen", detail: "Seen by an agent (latest). First seen 2 min ago" });
  });

  it.each([
    ["open", "Seen"], ["working", "Working"], ["needs-info", "Needs info"], ["done", "Done"], ["resolved", "Done"],
  ] as const)("shows the receipt with %s status", (status, label) => {
    const delivery = { [originalKey]: { deliveredAt, deliveredTo: "Claude Code", acknowledgedAt: deliveredAt } };
    expect(agentProgress(thread({ status, delivery }), false, now)).toMatchObject({
      label, detail: "Seen by Claude Code (latest). First seen 2 min ago",
    });
  });

  it("separates the latest recipient from the first delivery time", () => {
    const delivery = { [originalKey]: { deliveredAt, deliveredTo: "  Next agent  " } };
    expect(agentProgress(thread({ delivery, updatedAt: "2026-01-01T12:04:00.000Z" }), true, now)?.detail)
      .toBe("Seen by Next agent (latest). First seen 2 min ago");
  });

  it("uses the shared name fallback for a blank recipient", () => {
    const delivery = { [originalKey]: { deliveredAt, deliveredTo: "  " } };
    expect(agentProgress(thread({ delivery }), true, now)?.detail)
      .toBe("Seen by an agent (latest). First seen 2 min ago");
  });

  it.each(["working", "needs-info", "done", "resolved"] as const)("shows only the sent age for %s without a receipt", (status) => {
    expect(agentProgress(thread({ status }), true, now)?.detail).toBe("Sent 5 min ago");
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

function mount(items: Feedback[], supportsDelivery: boolean, failedInfoReads = 0) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  vi.stubGlobal("WebSocket", FeedbackSocket);
  const fetch = vi.fn((url: string) => {
    const path = new URL(url).pathname;
    if (path === "/feedback") return Promise.resolve(Response.json({ schemaVersion: SCHEMA_VERSION, items }));
    if (path === "/info") {
      if (failedInfoReads > 0) {
        failedInfoReads -= 1;
        return Promise.resolve(Response.json({
          schemaVersion: SCHEMA_VERSION, error: { code: "internal", message: "Transient error" },
        }, { status: 503 }));
      }
      return Promise.resolve(Response.json({
        schemaVersion: SCHEMA_VERSION, pid: 1, startedAt: createdAt,
        projectRoot: "/project", feedbackDirectory: "/project/.iterbar/feedback",
        ...(supportsDelivery ? { features: ["delivery"] } : {}),
      }));
    }
    if (path === "/announcement") return Promise.resolve(Response.json({ schemaVersion: SCHEMA_VERSION, announcement: null }));
    return Promise.resolve(new Response(null, { status: 404 }));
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
    clock,
    element: bar,
    root,
    openInbox: () => {
      bar.expanded = true;
      root.querySelector<HTMLButtonElement>("[data-role=inbox-toggle]")!.click();
    },
    badge: () => root.querySelector(".thread .badge")?.textContent,
    inbox: () => root.querySelector(".thread summary")?.textContent,
    pin: () => root.querySelector<HTMLButtonElement>("[data-role=pin]"),
    tooltip: () => root.querySelector<HTMLElement>(".pin-layer .tooltip"),
    fetch,
  };
}

function focusPin(button: HTMLButtonElement): void {
  vi.spyOn(button, "matches").mockReturnValue(true);
  button.dispatchEvent(new FocusEvent("focusin", { bubbles: true, composed: true }));
}

afterEach(() => {
  document.body.replaceChildren();
  history.replaceState(null, "", initialUrl);
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("agent progress in the mounted bar", () => {
  it("updates the inbox, pin and open tooltip from daemon events", async () => {
    const first = thread();
    const bar = mount([first], true);
    await vi.waitFor(() => expect(bar.badge()).toBe("Sent"));
    expect(bar.fetch).toHaveBeenCalledWith("http://127.0.0.1:4517/info?features=1", expect.objectContaining({ method: "GET" }));
    expect(bar.fetch.mock.calls.map(([url]) => new URL(url).pathname)).not.toContain("/delivery/delivered");
    expect(bar.inbox()).toContain("Not seen yet, sent 5 min ago");
    const button = bar.pin()!;
    expect(button.hidden).toBe(false);
    const originalGlyph = button.querySelector("path")?.getAttribute("d");
    expect(button.getAttribute("aria-label")).toBe("Open comment: Sent");
    focusPin(button);
    expect(bar.tooltip()?.textContent).toContain("Not seen yet");

    const seen = { ...first, updatedAt: deliveredAt, delivery: { [originalKey]: { deliveredAt, deliveredTo: "Claude Code" } } };
    FeedbackSocket.current.update(seen);
    expect(bar.badge()).toBe("Seen");
    expect(bar.inbox()).toContain("Seen by Claude Code (latest). First seen 2 min ago");
    expect(bar.pin()).toBe(button);
    expect(button.getAttribute("aria-label")).toBe("Open comment: Seen");
    expect(button.querySelector("path")?.getAttribute("d")).not.toBe(originalGlyph);
    expect(bar.tooltip()?.textContent).toContain("Seen by Claude Code (latest). First seen 2 min ago");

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

  it("keeps delivery support on navigation and reattachment", async () => {
    const navigation = new EventTarget();
    vi.stubGlobal("navigation", navigation);
    const first = thread();
    const bar = mount([first, thread({ id: "other-page", pageUrl: new URL("/other", first.pageUrl).href })], true);
    await vi.waitFor(() => expect(bar.pin()?.getAttribute("aria-label")).toBe("Open comment: Sent"));
    history.pushState(null, "", "/other");
    navigation.dispatchEvent(new Event("currententrychange"));
    expect(bar.pin()?.dataset.feedbackIds).toBe("other-page");
    expect(bar.pin()?.getAttribute("aria-label")).toBe("Open comment: Sent");
    bar.element.remove();
    document.body.append(bar.element);
    expect(bar.pin()?.getAttribute("aria-label")).toBe("Open comment: Sent");
  });

  it("shows an older thread's receipt on the shared pin while the newest thread is still sent", async () => {
    const older = thread();
    const newer = thread({ id: "newer-feedback", createdAt: deliveredAt, updatedAt: deliveredAt });
    const bar = mount([older, newer], true);
    await vi.waitFor(() => expect(bar.pin()?.getAttribute("aria-label")).toBe("Open 2 comments: Sent, Sent"));
    const pin = bar.pin()!;
    const glyph = pin.querySelector("path")?.getAttribute("d");
    focusPin(pin);
    FeedbackSocket.current.update({
      ...older, updatedAt: deliveredAt, delivery: { [originalKey]: { deliveredAt, deliveredTo: "First agent" } },
    });
    expect(bar.root.querySelectorAll("[data-role=pin]")).toHaveLength(1);
    expect(pin.querySelector("path")?.getAttribute("d")).toBe(glyph);
    expect(pin.getAttribute("aria-label")).toBe("Open 2 comments: Sent, Seen");
    expect(bar.tooltip()?.textContent).toContain("Comment 1: Sent. Not seen yet, sent 2 min ago");
    expect(bar.tooltip()?.textContent).toContain("Comment 2: Seen. Seen by First agent (latest). First seen 2 min ago");
  });

  it("shows acknowledgement alone as Seen and leaves metadata on its own selector", async () => {
    const first = thread();
    const bar = mount([first], true);
    await vi.waitFor(() => expect(bar.badge()).toBe("Sent"));
    focusPin(bar.pin()!);
    FeedbackSocket.current.update({
      ...first, updatedAt: deliveredAt, delivery: { [originalKey]: { acknowledgedAt: deliveredAt } },
    });
    expect(bar.badge()).toBe("Seen");
    expect(bar.pin()?.getAttribute("aria-label")).toBe("Open comment: Seen");
    expect(bar.tooltip()?.textContent).toBe("SeenAcknowledged");
    expect(bar.root.querySelector(".thread-delivery")?.textContent).toBe("Acknowledged");
    const metadata = bar.root.querySelectorAll(".thread-meta");
    expect(metadata).toHaveLength(1);
    expect(metadata[0]?.closest(".thread-body")).not.toBeNull();
  });

  it("refreshes ages when the inbox and pin tooltip open and while they are visible", async () => {
    vi.stubGlobal("navigation", new EventTarget());
    const bar = mount([thread()], true);
    await vi.waitFor(() => expect(bar.badge()).toBe("Sent"));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const pin = bar.pin()!;
    bar.clock.mockReturnValue(now + 60_000);
    bar.openInbox();
    focusPin(pin);
    expect(bar.inbox()).toContain("sent 6 min ago");
    expect(bar.tooltip()?.textContent).toContain("sent 6 min ago");

    bar.clock.mockReturnValue(now + 180_000);
    vi.advanceTimersByTime(1000);
    expect(bar.inbox()).toContain("sent 8 min ago");
    expect(bar.tooltip()?.textContent).toContain("sent 8 min ago");
  });

  it("retries transient delivery discovery on the same socket", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const bar = mount([thread()], true, 1);
    await vi.waitFor(() => expect(bar.badge()).toBe("Open"));
    const socket = FeedbackSocket.current;
    await vi.advanceTimersByTimeAsync(1000);
    expect(bar.badge()).toBe("Sent");
    expect(bar.pin()?.getAttribute("aria-label")).toBe("Open comment: Sent");
    expect(FeedbackSocket.current).toBe(socket);
  });

  it("dismisses a hovered pin tooltip on Escape with focus outside the bar", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const bar = mount([thread()], true);
    await vi.waitFor(() => expect(bar.badge()).toBe("Sent"));
    const pageField = document.body.appendChild(document.createElement("input"));
    pageField.focus();
    bar.pin()!.dispatchEvent(new Event("pointerover", { bubbles: true, composed: true }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(bar.tooltip()?.hidden).toBe(false);
    pageField.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
    expect(bar.tooltip()?.hidden).toBe(true);
    expect(document.activeElement).toBe(pageField);
  });

  it("does not open a tooltip when focus leaves the composer after a pointer click", async () => {
    const bar = mount([thread()], true);
    await vi.waitFor(() => expect(bar.badge()).toBe("Sent"));
    const pin = bar.pin()!;
    focusPin(pin);
    pin.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    bar.root.querySelector("[data-role=composer-text]")!.dispatchEvent(new FocusEvent("focusout", {
      bubbles: true, composed: true, relatedTarget: pin,
    }));
    expect(bar.tooltip()?.hidden).toBe(true);
  });

  it("limits a shared pin tooltip to its first three comments and an inbox count", async () => {
    const items = Array.from({ length: 14 }, (_, index) => thread({
      id: `feedback-${index + 1}`,
      createdAt: new Date(now - (index + 1) * 60_000).toISOString(),
      updatedAt: new Date(now).toISOString(),
    }));
    const bar = mount(items, true);
    await vi.waitFor(() => expect(bar.badge()).toBe("Sent"));
    const pin = bar.pin()!;
    focusPin(pin);
    expect(pin.querySelector(".pin-count")?.textContent).toBe("14");
    expect(bar.tooltip()?.querySelector(".tooltip-detail")?.textContent).toBe([
      "Comment 1: Sent. Not seen yet, sent 1 min ago",
      "Comment 2: Sent. Not seen yet, sent 2 min ago",
      "Comment 3: Sent. Not seen yet, sent 3 min ago",
      "11 more in the inbox.",
    ].join(" · "));
  });

  it("keeps a keyboard-focused pin tooltip on pointer exit until Escape or blur", async () => {
    const bar = mount([thread()], true);
    await vi.waitFor(() => expect(bar.badge()).toBe("Sent"));
    const pin = bar.pin()!;
    vi.spyOn(pin, "matches").mockReturnValue(true);
    pin.focus();
    expect(bar.root.activeElement).toBe(pin);
    pin.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, composed: true }));
    pin.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, composed: true }));
    expect(bar.tooltip()?.hidden).toBe(false);
    expect(pin.getAttribute("aria-describedby")).toBe("iterbar-tooltip");

    pin.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
    expect(bar.tooltip()?.hidden).toBe(true);
    expect(pin.hasAttribute("aria-describedby")).toBe(false);
    pin.blur();
    pin.focus();
    expect(bar.tooltip()?.hidden).toBe(false);
    pin.blur();
    expect(bar.tooltip()?.hidden).toBe(true);
    expect(pin.hasAttribute("aria-describedby")).toBe(false);
  });

  it("leaves a page control's tooltip attributes alone when the pointer leaves a pin for it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const bar = mount([thread()], true);
    await vi.waitFor(() => expect(bar.badge()).toBe("Sent"));
    const pin = bar.pin()!;
    const description = document.createElement("span");
    description.id = "page-description";
    const control = document.createElement("button");
    control.dataset.role = "pin";
    control.dataset.tip = "Page tooltip";
    control.setAttribute("aria-describedby", description.id);
    document.body.append(control, description);

    pin.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, composed: true }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(bar.tooltip()?.hidden).toBe(false);
    const tooltip = bar.tooltip()!;
    pin.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, composed: true, relatedTarget: control }));
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
    expect(control.getAttribute("aria-describedby")).toBe(description.id);
    expect(tooltip.hidden).toBe(true);
  });

  it("keeps the old inbox status and pin label when the daemon lacks delivery support", async () => {
    const bar = mount([thread({ status: "working" })], false);
    await vi.waitFor(() => expect(bar.badge()).toBe("In progress"));
    expect(bar.inbox()).not.toContain("Not seen yet");
    expect(bar.pin()?.getAttribute("aria-label")).toBe("Open comment");
    expect(bar.pin()?.title).toBe("Open comment");
  });
});
