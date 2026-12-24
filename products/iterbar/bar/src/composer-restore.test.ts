// @vitest-environment jsdom
import type { Feedback, FeedbackDraft } from "@iterbar/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonConnection } from "./connection.js";
import { COMPOSER_STORAGE_KEY, ComposerStore, MAX_DRAFT_AGE_MS, RESTORED_SCREENSHOT_REASON, type StoredDraft } from "./draft-persistence.js";
import { mountIterbarBar, type IterbarBarElement } from "./element.js";

const PROJECT = "/fake/project";
const KEY = `${COMPOSER_STORAGE_KEY}:${PROJECT}`;
const UNSENT = "Unsent: the page reloaded before the daemon confirmed this comment. Press Retry to send it again.";

const comment = (overrides: Partial<StoredDraft> = {}): Omit<StoredDraft, "id"> => ({
  text: "Fake comment", attemptId: "attempt-fake", evidence: false, pageUrl: "http://localhost:3000/", activeVariants: [],
  target: { selector: "#save", textExcerpt: "Save", boundingBox: { x: 0, y: 0, width: 1, height: 1 }, sourceLocation: null }, ...overrides,
});
const seed = (overrides?: Partial<StoredDraft>) => new ComposerStore(PROJECT).save(comment(overrides), () => "composer-fake");
const kept = () => new ComposerStore(PROJECT).load();

let bar: IterbarBarElement;
/** What the daemon does with each comment it is sent. */
let answer: (draft: FeedbackDraft) => Promise<Feedback>;
let sent: FeedbackDraft[];

/** Loads the page again: a new bar, with only what the browser kept. */
function reload(options: { project?: string | null; evidence?: boolean } = {}): void {
  // A page that goes away tells the bar nothing, while taking the bar out of the page closes its composer.
  const storage = [localStorage, sessionStorage].map((area) => [area, Object.entries(area)] as const);
  document.querySelector("iterbar-bar")?.replaceWith();
  for (const [area, items] of storage) for (const [key, value] of items) area.setItem(key, value as string);
  bar = mountIterbarBar({ project: PROJECT, daemonUrl: "http://127.0.0.1:4555", token: "0".repeat(64), ...options });
}

const part = <T extends HTMLElement = HTMLElement>(role: string) => bar.shadowRoot!.querySelector<T>(`[data-role=composer-${role}]`)!;
const box = () => part<HTMLTextAreaElement>("text");
const open = () => !bar.shadowRoot!.querySelector<HTMLElement>("[data-section=composer]")!.hidden;

function type(text: string): void {
  box().value = text;
  box().dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  sent = [];
  answer = async (draft) => ({ ...draft, id: "fake-1", status: "open", screenshot: null, evidence: null, replies: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }) as unknown as Feedback;
  vi.spyOn(DaemonConnection.prototype, "start").mockReturnValue(undefined);
  vi.spyOn(DaemonConnection.prototype, "sendFeedback").mockImplementation((draft) => {
    sent.push(draft);
    return answer(draft);
  });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("CSS", { escape: String });
  document.body.innerHTML = '<button id="save">Save</button>';
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ComposerStore", () => {
  it("gives each tab its own comment, and forgets it once saved as none", () => {
    seed();
    const tab = sessionStorage.getItem(KEY)!;
    sessionStorage.clear();
    expect(kept()).toBeNull();
    new ComposerStore(PROJECT).save(comment({ text: "Other tab" }), () => "composer-other");
    expect(kept()?.text).toBe("Other tab");
    new ComposerStore(PROJECT).save(null, () => "composer-unused");
    expect(kept()).toBeNull();
    sessionStorage.setItem(KEY, tab);
    expect(kept()).toEqual({ id: "composer-fake", ...comment() });
  });

  it("drops a comment older than 7 days, and ignores a corrupt value", () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    seed();
    vi.advanceTimersByTime(MAX_DRAFT_AGE_MS + 1);
    expect(kept()).toBeNull();
    localStorage.setItem(KEY, "{corrupt");
    expect(kept()).toBeNull();
  });

  it("stores nothing without session storage", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Fake refusal", "SecurityError");
    });
    seed();
    expect(localStorage).toHaveLength(0);
  });
});

describe("the composer after a reload", () => {
  it("opens with its text, on its element, in comment mode", () => {
    seed();
    reload();
    expect(open()).toBe(true);
    expect(box().value).toBe("Fake comment");
    expect(part("target").textContent).toContain("Save");
    expect(part("missing").hidden).toBe(true);
    expect(bar.commentMode).toBe(true);
    expect(bar.shadowRoot!.querySelector<HTMLElement>("[data-role=pick-picked]")!.hidden).toBe(false);
    expect(part("send").textContent).toBe("Send");
    expect(part("error").hidden).toBe(true);
  });

  it("keeps what is typed next, and nothing once the text is empty", () => {
    seed();
    reload();
    type("Typed on");
    reload();
    expect(box().value).toBe("Typed on");
    type("  ");
    reload();
    expect(open()).toBe(false);
  });

  it.each([
    ["cancelled", () => part("cancel").click()],
    ["left with Escape", () => (bar.commentMode = false)],
    ["moved to the draft tray", () => part("draft").click()],
    ["sent", () => part("send").click()],
  ])("does not come back once %s", async (_name, end) => {
    seed();
    reload();
    end();
    await vi.waitFor(() => expect(kept()).toBeNull());
    reload();
    expect(open()).toBe(false);
  });

  it("says when its element is not on the page, still sends, and follows the element once it is there", async () => {
    document.body.replaceChildren();
    seed();
    reload();
    expect(part("missing").hidden).toBe(false);
    expect(part("missing").textContent).toBe("Element not found on this page");
    document.body.insertAdjacentHTML("beforeend", '<button id="save">Save</button>');
    await vi.waitFor(() => expect(part("missing").hidden).toBe(true));
    document.getElementById("save")!.remove();
    await vi.waitFor(() => expect(part("missing").hidden).toBe(false));
    part("send").click();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ text: "Fake comment", target: comment().target, screenshotUnavailableReason: RESTORED_SCREENSHOT_REASON });
  });

  it("shows a comment that was being sent as unsent, and its retry is the same attempt", async () => {
    seed();
    reload();
    answer = () => new Promise(() => {});
    part("send").click();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    reload();
    expect(box().value).toBe("Fake comment");
    expect(part("error").textContent).toBe(UNSENT);
    expect(part("send").textContent).toBe("Retry");
    answer = async (draft) => ({ ...draft, id: "fake-1", replies: [] }) as unknown as Feedback;
    part("send").click();
    await vi.waitFor(() => expect(open()).toBe(false));
    expect(sent.map((draft) => draft.attemptId)).toEqual(["attempt-fake", "attempt-fake"]);
    expect(kept()).toBeNull();
  });

  it("offers a retry after a daemon error, before and after a reload, and a changed comment is a new one", async () => {
    seed();
    reload();
    answer = () => Promise.reject(new Error("Fake daemon error"));
    part("send").click();
    await vi.waitFor(() => expect(part("send").textContent).toBe("Retry"));
    expect(part("error").textContent).toBe("Fake daemon error");
    reload();
    expect(part("send").textContent).toBe("Retry");
    type("Changed");
    expect(part("send").textContent).toBe("Send");
    expect(kept()).toMatchObject({ text: "Changed" });
    expect(kept()?.sending).toBeUndefined();
    expect(kept()?.attemptId).not.toBe("attempt-fake");
  });

  it.each([[true, "attempt-fake"], [false, expect.not.stringMatching(/^attempt-fake$/u)]])(
    "keeps the evidence choice only while the bar records it (%s)", (evidence, attemptId) => {
      seed({ evidence: true });
      reload({ evidence });
      expect(kept()).toMatchObject({ evidence, attemptId });
    });

  it("follows the project the bar is given later", () => {
    seed();
    reload({ project: null });
    expect(open()).toBe(false);
    bar.project = PROJECT;
    expect(box().value).toBe("Fake comment");
    bar.project = "/fake/other";
    expect(box().value).toBe("Fake comment");
    expect(kept()).toBeNull();
    expect(new ComposerStore("/fake/other").load()).not.toBeNull();
  });

  it("keeps a project's own stored comment while another is open, and opens it once that one is done", async () => {
    seed();
    const there = "/fake/other";
    new ComposerStore(there).save(comment({ text: "Stored there", attemptId: "attempt-there" }), () => "composer-there");
    reload();
    bar.project = there;
    type("Typed on");
    expect(new ComposerStore(there).load()?.text).toBe("Stored there");
    expect(kept()?.text).toBe("Typed on");
    part("cancel").click();
    await vi.waitFor(() => expect(box().value).toBe("Stored there"));
    expect(kept()).toBeNull();
  });

  it("stays stored with its earlier project when there is no room to move it", () => {
    seed();
    reload();
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (this === localStorage && key.endsWith("/fake/other")) throw new DOMException("Fake quota", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    bar.project = "/fake/other";
    expect(kept()?.text).toBe("Fake comment");
  });

  it("makes room for its draft when it moves to the tray and storage is full", () => {
    seed();
    reload();
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      // Room for one copy of the text.
      const rest = Object.entries(localStorage).filter(([other]) => other !== key).map(([, each]) => each as string).join("");
      if (`${rest}${value}`.split("Fake comment").length > 2) throw new DOMException("Fake quota", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    part("draft").click();
    reload();
    expect(bar.draftCount).toBe(1);
  });

  it("does not store its comment again when more tabs than are kept have one open", () => {
    const store = new ComposerStore(PROJECT);
    seed();
    store.load();
    const others = Array.from({ length: 100 }, (_, i) => ({ id: `composer-${i}`, ...comment(), createdAt: Date.now() }));
    localStorage.setItem(KEY, JSON.stringify(others));
    expect(store.lostTo(new StorageEvent("storage", { key: KEY }))).toBe(false);
  });

  describe("in a duplicated tab, which starts with this tab's session storage", () => {
    /** The other tab: what `act` does to its comment, with a session storage of its own. */
    function otherTab(act: (store: ComposerStore) => void): void {
      const mine = sessionStorage.getItem(KEY)!;
      sessionStorage.setItem(KEY, "composer-fake");
      const store = new ComposerStore(PROJECT);
      store.load();
      act(store);
      sessionStorage.setItem(KEY, mine);
      window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    }
    const stored = () => JSON.parse(localStorage.getItem(KEY)!) as StoredDraft[];
    const texts = () => stored().map(({ text }) => text).sort();

    it.each([[true], [false]])("each keeps its own text (typed on here afterwards: %s)", (typedOn) => {
      seed();
      reload();
      otherTab((store) => store.save(comment({ text: "Typed in the other tab", attemptId: "attempt-other" }), () => "composer-other"));
      const mine = typedOn ? "Typed here" : "Fake comment";
      if (typedOn) type(mine);
      expect(texts()).toEqual([mine, "Typed in the other tab"].sort());
      reload();
      expect(box().value).toBe(mine);
      part("cancel").click();
      expect(texts()).toEqual(["Typed in the other tab"]);
    });

    it("the comment stays here when the other one is cancelled", () => {
      seed();
      reload();
      otherTab((store) => store.save(null, () => "composer-other"));
      reload();
      expect(box().value).toBe("Fake comment");
    });

    it("a comment cancelled here does not come back when the other tab stores its own again", () => {
      seed();
      reload();
      part("cancel").click();
      const other = { id: "composer-fake", ...comment(), createdAt: Date.now() };
      localStorage.setItem(KEY, JSON.stringify([other]));
      reload();
      expect(open()).toBe(false);
      expect(texts()).toEqual(["Fake comment"]);
    });

    it("each keeps its own element and evidence choice when the text is the same", () => {
      seed();
      reload();
      otherTab((store) => store.save(comment({ attemptId: "attempt-other", target: { ...comment().target!, selector: "#other" } }), () => "composer-other"));
      expect(stored().map(({ target }) => target!.selector).sort()).toEqual(["#other", "#save"]);
      expect(kept()?.target!.selector).toBe("#save");
    });

    it("a changed comment is not sent as the attempt both tabs started with", async () => {
      seed();
      reload();
      type("Typed here");
      part("send").click();
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]!.attemptId).not.toBe("attempt-fake");
    });
  });
});
