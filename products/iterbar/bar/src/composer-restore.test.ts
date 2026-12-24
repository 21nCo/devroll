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
/** Stores a comment as a page of this tab does: it knows the one stored before. */
function store(value: Omit<StoredDraft, "id"> | null, project: string | null = PROJECT): void {
  const page = new ComposerStore(project);
  page.load();
  page.save(value);
}
const seed = (overrides?: Partial<StoredDraft>) => store(comment(overrides));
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
  it("keeps one comment for each project, and none once saved as none", () => {
    seed();
    new ComposerStore(null).save(comment({ text: "Without a project" }));
    expect(kept()).toEqual({ id: "composer", ...comment() });
    expect(new ComposerStore(null).load()?.text).toBe("Without a project");
    store(null);
    expect(kept()).toBeNull();
    expect(new ComposerStore(null).load()).not.toBeNull();
  });

  it("stores and gives back nothing in a frame", () => {
    seed();
    const before = Object.entries(sessionStorage);
    vi.spyOn(window, "parent", "get").mockReturnValue({} as Window);
    expect(kept()).toBeNull();
    seed({ text: "In a frame" });
    new ComposerStore(PROJECT).save(null);
    expect(Object.entries(sessionStorage)).toEqual(before);
  });

  it("drops a comment older than 7 days, and ignores a corrupt value", () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    seed();
    vi.advanceTimersByTime(MAX_DRAFT_AGE_MS + 1);
    expect(kept()).toBeNull();
    sessionStorage.setItem(KEY, "{corrupt");
    expect(kept()).toBeNull();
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
    new ComposerStore(there).save(comment({ text: "Stored there", attemptId: "attempt-there" }));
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
      if (key.endsWith("/fake/other")) throw new DOMException("Fake quota", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    bar.project = "/fake/other";
    expect(kept()?.text).toBe("Fake comment");
  });

  describe("when Back brings a page out of the browser's memory", () => {
    const back = () => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

    it("shows the comment as a later page of the tab left it", () => {
      seed();
      reload();
      seed({ text: "Typed on in a later page", attemptId: "attempt-later" });
      back();
      expect(box().value).toBe("Typed on in a later page");
      expect(kept()?.text).toBe("Typed on in a later page");
      store(null);
      back();
      expect(open()).toBe(false);
      seed();
      back();
      expect(box().value).toBe("Fake comment");
    });

    it("keeps a comment there was no room to store", () => {
      seed();
      reload();
      const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Fake quota", "QuotaExceededError");
      });
      type("Typed without room");
      full.mockRestore();
      back();
      expect(box().value).toBe("Typed without room");
    });

    it("keeps both that comment and one a later page stored, which opens once it is done", async () => {
      seed();
      reload();
      const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Fake quota", "QuotaExceededError");
      });
      type("Typed without room");
      full.mockRestore();
      seed({ text: "Typed in a later page", attemptId: "attempt-later" });
      back();
      type("Typed without room, and on");
      expect(kept()?.text).toBe("Typed in a later page");
      part("cancel").click();
      await vi.waitFor(() => expect(box().value).toBe("Typed in a later page"));
      expect(kept()?.text).toBe("Typed in a later page");
    });

    it("keeps the comment on the screen when its stored copy became too old meanwhile", () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1));
      seed();
      reload();
      now.mockReturnValue(Date.UTC(2026, 0, 1) + MAX_DRAFT_AGE_MS + 1);
      expect(kept()).toBeNull();
      back();
      expect(box().value).toBe("Fake comment");
      type("Typed on");
      expect(kept()?.text).toBe("Typed on");
    });

    it("keeps the comment on the screen when storage is blocked meanwhile", () => {
      seed();
      reload();
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("Fake refusal", "SecurityError");
      });
      back();
      expect(box().value).toBe("Fake comment");
    });

    it("keeps a later page's comment stored when this one has no room to store it again", () => {
      seed();
      reload();
      seed({ text: "Typed in a later page", attemptId: "attempt-later" });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Fake quota", "QuotaExceededError");
      });
      back();
      expect(box().value).toBe("Typed in a later page");
      expect(kept()?.text).toBe("Typed in a later page");
    });
  });

  it("stays on the screen as typed when storage is full or blocked", () => {
    seed();
    reload();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Fake quota", "QuotaExceededError");
    });
    type("Typed without room");
    expect(box().value).toBe("Typed without room");
    bar.project = "/fake/other";
    expect(box().value).toBe("Typed without room");
  });

  it("is another attempt once changed, as a duplicated tab may have sent the one both started with", async () => {
    seed();
    reload();
    type("Typed here");
    part("send").click();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.attemptId).not.toBe("attempt-fake");
  });
});
