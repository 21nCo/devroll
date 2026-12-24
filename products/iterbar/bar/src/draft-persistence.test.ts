// @vitest-environment jsdom
import { SCHEMA_VERSION, type Feedback, type FeedbackDraft } from "@iterbar/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonConnection } from "./connection.js";
import {
  DraftStore, draftsStorageKey, MAX_DRAFT_AGE_MS, MAX_STORED_DRAFTS_LENGTH, RESTORED_SCREENSHOT_REASON, type StoredDraft,
} from "./draft-persistence.js";
import { mountIterbarBar, type IterbarBarElement } from "./element.js";

const PROJECT = "/fake/project";
const KEY = draftsStorageKey(PROJECT);
const PAGE = "http://localhost:3000/";

function stored(id: string, overrides: Partial<StoredDraft> = {}): StoredDraft {
  return {
    id, text: `Fake text of ${id}`, attemptId: `attempt-${id}`, evidence: false,
    target: { selector: `#${id}`, textExcerpt: `Fake ${id}`, boundingBox: { x: 1, y: 2, width: 3, height: 4 }, sourceLocation: null },
    pageUrl: PAGE, activeVariants: [{ slot: "fake-slot", variant: "fake-variant" }], ...overrides,
  };
}

const entries = () => JSON.parse(localStorage.getItem(KEY) ?? "[]") as (StoredDraft & { createdAt: number })[];
const storedIds = () => entries().map((entry) => entry.id);
const seed = (...drafts: StoredDraft[]) => new DraftStore(PROJECT).save(drafts);
const load = (limit = 100) => new DraftStore(PROJECT).load(limit);

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DraftStore", () => {
  it("gives back what was stored, in order, for its own project only", () => {
    const drafts = [stored("b", { evidence: true }), stored("a", { target: null, activeVariants: [] })];
    expect(seed(...drafts)).toBe(true);
    expect(load()).toEqual(drafts);
    expect(new DraftStore("/fake/other").load(100)).toEqual([]);
    expect(new DraftStore(null).load(100)).toEqual([]);
  });

  it("writes nothing for a tray that was never used", () => {
    seed();
    expect(localStorage.length).toBe(0);
  });

  it("drops entries older than 7 days, counted from when the draft was first stored", () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    const store = new DraftStore(PROJECT);
    store.save([stored("a")]);
    vi.advanceTimersByTime(MAX_DRAFT_AGE_MS / 2);
    store.save([stored("a", { text: "Edited" }), stored("b")]);
    vi.advanceTimersByTime(MAX_DRAFT_AGE_MS / 2);
    expect(load().map((draft) => draft.text)).toEqual(["Edited", "Fake text of b"]);
    vi.advanceTimersByTime(1);
    expect(load().map((draft) => draft.id)).toEqual(["b"]);
  });

  it.each([
    ["text that is not JSON", "{"],
    ["a value that is not a list", '{"a":1}'],
    ["null", "null"],
    ["an oversized value", JSON.stringify([{ ...stored("a"), createdAt: Date.now(), pad: "x".repeat(MAX_STORED_DRAFTS_LENGTH) }])],
  ])("ignores %s, and stores over it", (_name, value) => {
    vi.spyOn(Storage.prototype, "getItem").mockReturnValueOnce(value).mockReturnValueOnce(value);
    const store = new DraftStore(PROJECT);
    expect(store.load(100)).toEqual([]);
    expect(store.save([stored("b")])).toBe(true);
    expect(storedIds()).toEqual(["b"]);
  });

  it("skips malformed entries and repeated ids, and keeps the rest", () => {
    const at = { createdAt: Date.now() };
    localStorage.setItem(KEY, JSON.stringify([
      null, 1, {}, { ...stored("a"), ...at, text: "x".repeat(20_001) }, { ...stored("a"), ...at, text: " " },
      { ...stored("a"), ...at, pageUrl: "file:///fake" }, { ...stored("a"), ...at, target: { selector: "" } },
      { ...stored("a"), ...at, attemptId: undefined }, { ...stored("a"), ...at, id: "Not an id" }, { ...stored("a"), createdAt: "now" },
      { ...stored("good"), ...at }, { ...stored("good"), ...at, text: "Repeated" },
    ]));
    expect(load()).toEqual([stored("good")]);
  });

  it("gives back a draft from a page whose address is longer than the protocol takes, if it is one", () => {
    // Cut at the protocol's limit, the second is no address and the third is one.
    const long = [`${PAGE}${"x".repeat(9000)}`, `http://${"a".repeat(8179)}:65536@localhost/`].map((pageUrl, i) => stored(`long-${i}`, { pageUrl }));
    const refused = ["http://localhost".padEnd(8192, " ") + "bad/", `file:///${"x".repeat(9000)}`].map((pageUrl, i) => stored(`bad-${i}`, { pageUrl }));
    localStorage.setItem(KEY, JSON.stringify([...refused, ...long].map((draft) => ({ ...draft, createdAt: Date.now() }))));
    expect(load()).toEqual(long);
  });

  it("does not take a draft that cannot be read back for one another tab removed", () => {
    const draft = stored("a", { target: { ...stored("a").target!, selector: "" } });
    const store = new DraftStore(PROJECT);
    store.save([draft]);
    expect(load()).toEqual([]);
    expect(store.sync([draft])).toEqual([draft]);
  });

  it("loads at most the given number and leaves the others stored", () => {
    seed(stored("a"), stored("b"), stored("c"));
    const store = new DraftStore(PROJECT);
    expect(store.load(2).map((draft) => draft.id)).toEqual(["a", "b"]);
    store.save([stored("b")]);
    expect(storedIds()).toEqual(["b", "c"]);
  });

  it("keeps another tab's drafts and edits, and does not bring back one that tab sent", () => {
    seed(stored("a"), stored("b"));
    const [one, two] = [new DraftStore(PROJECT), new DraftStore(PROJECT)];
    one.load(100);
    two.load(100);
    one.save([stored("b", { text: "Edited in one" }), stored("c")]);
    two.save([stored("a"), stored("b"), stored("d")]);
    expect(storedIds()).toEqual(["b", "c", "d"]);
    expect(entries()[0]!.text).toBe("Edited in one");
  });

  it("tells what another tab did to the drafts both hold, and keeps this tab's own changes", () => {
    seed(stored("sent"), stored("edited"), stored("mine"), stored("same"));
    const [one, two] = [new DraftStore(PROJECT), new DraftStore(PROJECT)];
    one.load(100);
    const tray = two.load(100);
    one.save([stored("edited", { text: "Edited in one" }), stored("mine"), stored("same")]);
    const mine = tray.map((draft) => (draft.id === "mine" ? stored("mine", { text: "Edited here" }) : draft));
    expect(two.sync(mine).map((draft) => draft.text)).toEqual(["Edited in one", "Edited here", "Fake text of same"]);
    localStorage.clear();
    expect(two.sync(mine)).toEqual(mine);
  });

  it("keeps an open draft that is only too old to restore, also after another is saved", () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    const store = new DraftStore(PROJECT);
    store.save([stored("old")]);
    vi.advanceTimersByTime(MAX_DRAFT_AGE_MS + 1);
    expect(store.sync([stored("old")])).toEqual([stored("old")]);
    const tray = [stored("old"), stored("new")];
    store.save(tray);
    expect(store.sync(tray)).toEqual(tray);
    expect(load().map((draft) => draft.id)).toEqual(["new"]);
  });

  it("keeps the tray, and stores it again, when what is stored cannot be read", () => {
    const store = new DraftStore(PROJECT);
    store.save([stored("a")]);
    localStorage.setItem(KEY, "{corrupt");
    expect(store.sync([stored("a")])).toEqual([stored("a")]);
    store.save([stored("a"), stored("b")]);
    expect(storedIds()).toEqual(["a", "b"]);
  });

  it("does not delete another tab's edit made while this tab was sending the draft", () => {
    seed(stored("a"));
    const [one, two] = [new DraftStore(PROJECT), new DraftStore(PROJECT)];
    one.load(100);
    two.load(100);
    two.save([stored("a", { text: "Edited in two" })]);
    one.save([]);
    expect(entries().map((entry) => entry.text)).toEqual(["Edited in two"]);
  });

  it("ignores an entry whose time is not a real one", () => {
    localStorage.setItem(KEY, JSON.stringify([{ ...stored("a"), createdAt: 0 }]).replace('"createdAt":0', '"createdAt":1e309'));
    expect(load()).toEqual([]);
  });

  it("stores the tray again after the page cleared its storage", () => {
    const store = new DraftStore(PROJECT);
    store.save([stored("a")]);
    localStorage.clear();
    store.save([stored("a"), stored("b")]);
    expect(storedIds()).toEqual(["a", "b"]);
  });

  it("still removes a draft when there is no room for a new one, and stores that one once there is", () => {
    const store = new DraftStore(PROJECT);
    store.save([stored("a"), stored("b")]);
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (value.includes('"c"')) throw new DOMException("Fake quota", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    expect(store.save([stored("b"), stored("c")])).toBe(false);
    expect(storedIds()).toEqual(["b"]);
    full.mockRestore();
    expect(store.save([stored("b"), stored("c")])).toBe(true);
    expect(storedIds()).toEqual(["b", "c"]);
  });

  it("does without storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Fake refusal", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Fake refusal", "SecurityError");
    });
    const store = new DraftStore(PROJECT);
    expect(store.load(100)).toEqual([]);
    expect(store.save([stored("a")])).toBe(false);
  });
});

describe("the bar's tray", () => {
  let posts: { draft: FeedbackDraft; screenshot: Blob | null }[];
  let fail: Error | null;

  beforeAll(() => {
    // jsdom lays nothing out, and has no CSS.escape (the ids here need no escaping).
    (globalThis as { CSS?: unknown }).CSS ??= { escape: (value: string) => value };
    Element.prototype.checkVisibility = () => true;
    Element.prototype.scrollIntoView = () => {};
  });

  beforeEach(() => {
    posts = [];
    fail = null;
    vi.spyOn(DaemonConnection.prototype, "start").mockImplementation(() => {});
    vi.spyOn(DaemonConnection.prototype, "sendFeedback").mockImplementation(async (draft, screenshot) => {
      if (fail) throw fail;
      posts.push({ draft, screenshot });
      const now = new Date().toISOString();
      return {
        ...draft, schemaVersion: SCHEMA_VERSION, id: `fake-${posts.length}`, status: "open", screenshot: null, evidence: null, replies: [],
        createdAt: now, updatedAt: now,
      } as unknown as Feedback;
    });
    document.body.innerHTML = '<button id="save">Save</button><p id="lead">Lead</p>';
  });

  /** Loads the bar as a page that was just (re)loaded does. */
  function mount(project: string | null = PROJECT): IterbarBarElement {
    document.querySelector("iterbar-bar")?.remove();
    return mountIterbarBar({ project, daemonUrl: "http://127.0.0.1:4555", token: "0".repeat(64) });
  }

  const all = (bar: IterbarBarElement, selector: string) => [...bar.shadowRoot!.querySelectorAll<HTMLElement>(selector)];
  const click = (bar: IterbarBarElement, selector: string) => all(bar, selector)[0]!.click();
  const texts = (bar: IterbarBarElement) => all(bar, ".draft p.draft-text").map((element) => element.textContent);
  const missing = (bar: IterbarBarElement) => all(bar, "[data-role=draft-missing]").map((element) => !element.hidden);

  function add(bar: IterbarBarElement, id: string, text: string): void {
    // Only the user's own (trusted) input picks, which jsdom cannot make: the picker's listener gets the click directly.
    const listen = vi.spyOn(window, "addEventListener");
    bar.commentMode = true;
    const target = document.getElementById(id)!;
    const event = {
      type: "click", button: 0, isTrusted: true, target, composedPath: () => [target], preventDefault: () => {}, stopImmediatePropagation: () => {},
    };
    const onClick = listen.mock.calls.find(([type]) => type === "click")![1] as unknown as (event: object) => void;
    listen.mockRestore();
    onClick(event);
    const box = all(bar, "[data-role=composer-text]")[0] as HTMLTextAreaElement;
    box.value = text;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    bar.commentMode = false;
  }

  it("comes back in order with its text after a reload, edits included", () => {
    const bar = mount();
    add(bar, "save", "First");
    add(bar, "lead", "Second");
    click(bar, "[data-role=draft-edit]");
    (all(bar, "[data-role=draft-text]")[0] as HTMLTextAreaElement).value = "First, edited";
    click(bar, "[data-role=draft-save]");

    const reloaded = mount();
    expect(texts(reloaded)).toEqual(["First, edited", "Second"]);
    expect(reloaded.draftCount).toBe(2);
    expect(missing(reloaded)).toEqual([false, false]);
    expect(all(reloaded, "[data-role=draft-pin]")).toHaveLength(2);
    expect(all(reloaded, "[data-role=drafts-empty]")[0]!.textContent).toContain("Drafts survive a page reload");
  });

  it("holds at most 100 restored drafts", () => {
    seed(...Array.from({ length: 101 }, (_, index) => stored(`d${index}`)));
    expect(mount().draftCount).toBe(100);
  });

  it("marks a draft whose element is gone, gives it no pin, and follows the element", async () => {
    seed(stored("save"), stored("gone"), stored("lead", { pageUrl: `${PAGE}other` }));
    const bar = mount();
    // Gone from the page, and on another page.
    expect(missing(bar)).toEqual([false, true, true]);
    expect(all(bar, "[data-role=draft-missing]")[1]!.textContent).toBe("Element not found on this page");
    expect(all(bar, "[data-role=draft-pin]")).toHaveLength(1);
    // The app renders it later, and removes the other.
    document.body.insertAdjacentHTML("beforeend", '<i id="gone">Late</i>');
    document.getElementById("save")!.remove();
    await vi.waitFor(() => expect(missing(bar)).toEqual([true, false, true]));
  });

  it("sends restored drafts, found or not, without a screenshot and with the reason, and forgets them", async () => {
    seed(stored("save"), stored("gone"));
    const bar = mount();
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(bar.draftCount).toBe(0));
    expect(posts.map((post) => post.draft)).toMatchObject(["save", "gone"].map((id) => ({
      text: `Fake text of ${id}`, attemptId: `attempt-${id}`, target: stored(id).target, pageUrl: PAGE,
      activeVariants: stored(id).activeVariants, screenshotUnavailableReason: RESTORED_SCREENSHOT_REASON,
    })));
    expect(posts.map((post) => post.screenshot)).toEqual([null, null]);
    expect(storedIds()).toEqual([]);
    expect(mount().draftCount).toBe(0);
  });

  it("keeps a refused draft stored, and forgets a removed one", async () => {
    seed(stored("save"), stored("lead"));
    const bar = mount();
    fail = new Error("Fake refusal");
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(all(bar, ".draft[data-state=failed]")).toHaveLength(2));
    expect(storedIds()).toEqual(["save", "lead"]);
    await vi.waitFor(() => expect((all(bar, "[data-role=draft-remove]")[0] as HTMLButtonElement).disabled).toBe(false));
    click(bar, "[data-role=draft-remove]");
    expect(storedIds()).toEqual(["lead"]);
    expect(texts(mount())).toEqual(["Fake text of lead"]);
  });

  it("restores without evidence, as a new attempt, when the bar's evidence is off", () => {
    seed(stored("save", { evidence: true }));
    mount();
    expect(entries()[0]).toMatchObject({ id: "save", evidence: false });
    expect(entries()[0]!.attemptId).not.toBe("attempt-save");
  });

  it("restores the drafts of a project given later, and stores the tray with it", () => {
    seed(stored("lead"));
    const bar = mount(null);
    add(bar, "save", "Before the project was known");
    bar.project = PROJECT;
    expect(texts(bar)).toEqual(["Fake text of lead", "Before the project was known"]);
    expect(storedIds()).toHaveLength(2);
    expect(new DraftStore(null).load(100)).toEqual([]);
  });

  it.each([
    ["given to a bar already in the page", () => {
      document.body.append(document.createElement("iterbar-bar"));
      return mountIterbarBar({ project: PROJECT, evidence: true });
    }],
    ["set before the bar's element is upgraded", () => {
      const host = document.implementation.createHTMLDocument().createElement("iterbar-bar");
      Object.assign(host, { project: PROJECT, evidence: true });
      document.body.append(host);
      return host as IterbarBarElement;
    }],
  ])("restores a draft with its evidence and attempt when both are %s", (_name, start) => {
    seed(stored("save", { evidence: true }));
    expect(start().draftCount).toBe(1);
    expect(entries()[0]).toMatchObject({ evidence: true, attemptId: "attempt-save" });
  });

  /** Another tab stores `drafts` in place of the ones it loaded, and this one is told. */
  function otherTab(...drafts: StoredDraft[]): void {
    const other = new DraftStore(PROJECT);
    other.load(100);
    other.save(drafts);
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
  }

  it("drops a draft another tab sent or removed, and takes its edit of one", () => {
    seed(stored("save"), stored("lead"));
    const bar = mount();
    otherTab(stored("lead", { text: "Edited elsewhere", attemptId: "attempt-elsewhere" }));
    expect(texts(bar)).toEqual(["Edited elsewhere"]);
    expect(entries()).toMatchObject([{ id: "lead", attemptId: "attempt-elsewhere" }]);
  });

  it("does not send a draft another tab removed, even before it is told", async () => {
    seed(stored("save"), stored("lead"));
    const bar = mount();
    const other = new DraftStore(PROJECT);
    other.load(100);
    other.save([stored("lead")]);
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(bar.draftCount).toBe(0));
    expect(posts.map((post) => post.draft.text)).toEqual(["Fake text of lead"]);
  });

  /** Opens the first draft's editor and, with `text`, types it. */
  function startEdit(bar: IterbarBarElement, text?: string): HTMLTextAreaElement {
    click(bar, "[data-role=draft-edit]");
    const area = all(bar, "[data-role=draft-text]")[0] as HTMLTextAreaElement;
    if (text !== undefined) {
      area.value = text;
      area.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return area;
  }

  it("shows another tab's edit in an open editor that was not typed in", () => {
    seed(stored("save"));
    const bar = mount();
    startEdit(bar);
    otherTab(stored("save", { text: "Edited elsewhere" }));
    expect((all(bar, "[data-role=draft-text]")[0] as HTMLTextAreaElement).value).toBe("Edited elsewhere");
    click(bar, "[data-role=draft-save]");
    expect(entries().map((entry) => entry.text)).toEqual(["Edited elsewhere"]);
  });

  it.each([
    ["edited", true, [stored("save", { text: "Edited elsewhere" })], ["Edited elsewhere", "Typed here, and on"]],
    ["edited, before this tab is told,", false, [stored("save", { text: "Edited elsewhere" })], ["Edited elsewhere", "Typed here, and on"]],
    ["removed", true, [], ["Typed here, and on"]],
  ])("keeps what is typed as a draft of its own when another tab %s the draft", (_name, told, theirs, expected) => {
    seed(stored("save"));
    const bar = mount();
    startEdit(bar, "Typed here");
    if (told) otherTab(...theirs);
    else {
      const other = new DraftStore(PROJECT);
      other.load(100);
      other.save(theirs);
    }
    const area = all(bar, "[data-role=draft-text]")[0] as HTMLTextAreaElement;
    expect(area.value).toBe("Typed here");
    area.value = "Typed here, and on";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    click(bar, "[data-role=draft-save]");
    expect(texts(bar)).toEqual(expected);
    expect(entries().map((entry) => entry.text)).toEqual(expected);
    expect(new Set(entries().map((entry) => entry.attemptId)).size).toBe(expected.length);
  });

  it.each(["the Cancel button", "Escape"])("drops the kept text when the edit is cancelled with %s", (way) => {
    seed(stored("save"));
    const bar = mount();
    startEdit(bar, "Typed here");
    otherTab(stored("save", { text: "Edited elsewhere" }));
    expect(entries().map((entry) => entry.text)).toEqual(["Edited elsewhere", "Typed here"]);
    if (way === "Escape") {
      all(bar, "[data-role=draft-text]")[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    } else click(bar, "[data-role=draft-cancel]");
    expect(texts(bar)).toEqual(["Edited elsewhere"]);
    expect(entries().map((entry) => entry.text)).toEqual(["Edited elsewhere"]);
  });

  it.each([
    ["text", "", { text: "Kept and edited elsewhere" }],
    ["text, with this editor blank", "blank", { text: "Kept and edited elsewhere" }],
    ["evidence", "", { attemptId: "attempt-elsewhere" }],
  ])("does not drop a kept draft another tab has changed since (%s)", (_name, blank, change) => {
    seed(stored("save"));
    const bar = mount();
    startEdit(bar, "Typed here");
    otherTab(stored("save", { text: "Edited elsewhere" }));
    const [first, kept] = entries();
    if (blank) {
      const area = all(bar, "[data-role=draft-text]")[0] as HTMLTextAreaElement;
      area.value = "";
      area.dispatchEvent(new Event("input", { bubbles: true }));
    }
    otherTab(first!, { ...kept!, ...change });
    click(bar, "[data-role=draft-cancel]");
    expect(entries()).toMatchObject([{ text: "Edited elsewhere" }, { text: "Typed here", ...change }]);
  });

  it("keeps a draft the daemon refuses, such as one from a page with a very long address, also after a reload", async () => {
    const page = location.href;
    history.replaceState(null, "", `/${"x".repeat(9000)}`);
    let bar = mount();
    add(bar, "save", "Typed on a page with a long address");
    history.replaceState(null, "", page);
    fail = new Error("Fake refusal");
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(DaemonConnection.prototype.sendFeedback).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect((all(bar, "[data-role=drafts-send]")[0] as HTMLButtonElement).disabled).toBe(false));
    expect(texts(bar)).toEqual(["Typed on a page with a long address"]);
    bar = mount();
    expect(texts(bar)).toEqual(["Typed on a page with a long address"]);
    click(bar, "[data-role=draft-remove]");
    expect(bar.draftCount).toBe(0);
    expect(storedIds()).toEqual([]);
  });

  /** A bar whose one draft was edited to "Edited here" while storage had no room for it. */
  function mountWithUnstoredEdit(): IterbarBarElement {
    seed(stored("save", { evidence: true }));
    const bar = mount();
    bar.evidence = true;
    startEdit(bar, "Edited here");
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Fake quota", "QuotaExceededError");
    });
    click(bar, "[data-role=draft-save]");
    full.mockRestore();
    expect(entries().map((entry) => entry.text)).toEqual(["Fake text of save"]);
    return bar;
  }

  it("keeps an unstored edit when the edit after it is cancelled, and another tab edited the draft meanwhile", () => {
    const bar = mountWithUnstoredEdit();
    startEdit(bar, "Edited here, and on");
    otherTab(stored("save", { text: "Edited elsewhere", attemptId: "attempt-elsewhere" }));
    click(bar, "[data-role=draft-cancel]");
    expect(texts(bar)).toEqual(["Edited elsewhere", "Edited here"]);
    expect(entries().map((entry) => entry.text)).toEqual(["Edited elsewhere", "Edited here"]);
  });

  it("keeps one draft when another tab only removed the evidence of one edited here", () => {
    const bar = mountWithUnstoredEdit();
    otherTab({ ...entries()[0]!, evidence: false, attemptId: "attempt-elsewhere" });
    expect(texts(bar)).toEqual(["Edited here"]);
  });

  it("keeps both texts when an edit there was no room for meets another tab's edit", () => {
    const bar = mountWithUnstoredEdit();
    otherTab(stored("save", { text: "Edited elsewhere", attemptId: "attempt-elsewhere" }));
    expect(texts(bar)).toEqual(["Edited elsewhere", "Edited here"]);
    expect(entries().map((entry) => entry.text)).toEqual(["Edited elsewhere", "Edited here"]);
    expect(new Set(entries().map((entry) => entry.attemptId)).size).toBe(2);
  });

  /** A bar that records evidence, whose first draft was edited to "Edited here" while storage had no room for it. */
  function mountUnstored(...others: StoredDraft[]): IterbarBarElement {
    seed(stored("save", { evidence: true }), ...others);
    const bar = mountIterbarBar({ project: PROJECT, evidence: true });
    startEdit(bar, "Edited here");
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Fake quota", "QuotaExceededError");
    });
    click(bar, "[data-role=draft-save]");
    full.mockRestore();
    expect(entries()[0]).toMatchObject({ text: "Fake text of save", evidence: true });
    return bar;
  }

  describe("when this tab saves before it is told of another tab's edit", () => {
    /** Another tab edits the draft; its storage event has not arrived here yet. */
    const editElsewhere = () => {
      const other = new DraftStore(PROJECT);
      other.save(other.load(100).map((draft) => (draft.id === "save" ? { ...draft, text: "Edited elsewhere", attemptId: "attempt-elsewhere" } : draft)));
    };
    const tell = () => window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    const storedTexts = () => entries().map((entry) => entry.text);

    it("keeps that edit, and an edit here that had no room, when a different draft is removed", () => {
      const bar = mountUnstored(stored("lead"));
      editElsewhere();
      all(bar, "[data-role=draft-remove]")[1]!.click();
      expect(storedTexts()).toEqual(["Edited elsewhere"]);
      expect(texts(bar)).toEqual(["Edited here"]);
      tell();
      expect(texts(bar)).toEqual(["Edited elsewhere", "Edited here"]);
      expect(storedTexts()).toEqual(["Edited elsewhere", "Edited here"]);
    });

    it("keeps that edit when the draft's evidence is removed here, and the evidence stays removed", () => {
      seed(stored("save", { evidence: true }));
      const bar = mountIterbarBar({ project: PROJECT, evidence: true });
      editElsewhere();
      click(bar, "[data-role=draft-evidence-remove]");
      expect(storedTexts()).toEqual(["Edited elsewhere"]);
      tell();
      expect(texts(bar)).toEqual(["Edited elsewhere"]);
      expect(entries()).toMatchObject([{ text: "Edited elsewhere", evidence: false }]);
      expect(entries()[0]!.attemptId).not.toBe("attempt-elsewhere");
    });
  });

  it("leaves evidence off that was removed here from a draft both tabs edited", () => {
    const bar = mountUnstored();
    const theirs = { ...entries()[0]!, text: "Edited elsewhere", attemptId: "attempt-elsewhere" };
    const other = new DraftStore(PROJECT);
    other.load(100);
    other.save([theirs]);
    click(bar, "[data-role=draft-evidence-remove]");
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    expect(entries()).toMatchObject([{ text: "Edited elsewhere", evidence: false }, { text: "Edited here", evidence: false }]);
  });

  it("leaves evidence off that another tab removed from a draft with an unstored edit here", () => {
    const bar = mountUnstored();
    const before = entries()[0]!.attemptId;
    otherTab({ ...entries()[0]!, evidence: false, attemptId: "attempt-elsewhere" });
    expect(entries()).toMatchObject([{ text: "Edited here", evidence: false }]);
    expect([before, "attempt-elsewhere"]).not.toContain(entries()[0]!.attemptId);
    expect(texts(bar)).toEqual(["Edited here"]);
  });

  it("does not bring back a draft another tab edited and removed while its evidence was removed here", () => {
    seed(stored("save", { evidence: true }));
    const bar = mountIterbarBar({ project: PROJECT, evidence: true });
    const other = new DraftStore(PROJECT);
    other.load(100);
    other.save([stored("save", { evidence: true, text: "Edited elsewhere" })]);
    click(bar, "[data-role=draft-evidence-remove]");
    other.save([]);
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    expect(bar.draftCount).toBe(0);
    expect(entries()).toEqual([]);
  });

  it("stores an edit that had no room once there is some, after another tab removed its own version", () => {
    const bar = mountUnstored(stored("lead"));
    const other = new DraftStore(PROJECT);
    const theirs = other.load(100);
    other.save([{ ...theirs[0]!, text: "Edited elsewhere" }, theirs[1]!]);
    all(bar, "[data-role=draft-remove]")[1]!.click();
    other.save([]);
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    expect(texts(bar)).toEqual(["Edited here"]);
    expect(entries().map((entry) => entry.text)).toEqual(["Edited here"]);
  });

  it("stores the removal of evidence at once, also when another tab edited the text", () => {
    seed(stored("save", { evidence: true }));
    const bar = mountIterbarBar({ project: PROJECT, evidence: true });
    const other = new DraftStore(PROJECT);
    other.load(100);
    other.save([stored("save", { evidence: true, text: "Edited elsewhere" })]);
    click(bar, "[data-role=draft-evidence-remove]");
    expect(entries()).toMatchObject([{ text: "Edited elsewhere", evidence: false }]);
    expect(entries()[0]!.attemptId).not.toBe("attempt-save");
  });

  it("does not store a removed draft again, with its evidence removed here, when an unrelated draft goes", () => {
    seed(stored("save", { evidence: true }), stored("lead"));
    const bar = mountIterbarBar({ project: PROJECT, evidence: true });
    const other = new DraftStore(PROJECT);
    other.load(100);
    other.save([stored("save", { evidence: true, text: "Edited elsewhere" }), stored("lead")]);
    click(bar, "[data-role=draft-evidence-remove]");
    other.save([stored("lead")]);
    all(bar, "[data-role=draft-remove]")[1]!.click();
    expect(entries()).toEqual([]);
  });

  it("gives another tab's text an attempt of its own when evidence is removed here, not one sent with the old text", () => {
    seed(stored("save", { evidence: true }));
    const store = new DraftStore(PROJECT);
    store.load(100);
    const other = new DraftStore(PROJECT);
    other.load(100);
    // Sent from this tab as "attempt-sent", with no answer; the daemon may hold it.
    const sent = stored("save", { attemptId: "attempt-sent" });
    other.save([stored("save", { evidence: true, text: "Edited elsewhere", attemptId: "attempt-elsewhere" })]);
    store.save([sent]);
    expect(entries()).toMatchObject([{ text: "Edited elsewhere", evidence: false }]);
    expect(["attempt-sent", "attempt-elsewhere", "attempt-save"]).not.toContain(entries()[0]!.attemptId);
  });

  it("stores the removal of evidence also while an edit of another draft has no room", () => {
    const bar = mountUnstored(stored("lead", { evidence: true }));
    const other = new DraftStore(PROJECT);
    other.load(100);
    other.save([entries()[0]!, stored("lead", { evidence: true, text: "Edited elsewhere" })]);
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (value.includes("Edited here")) throw new DOMException("Fake quota", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    all(bar, "[data-role=draft-evidence-remove]")[1]!.click();
    expect(entries()).toMatchObject([{ text: "Fake text of save", evidence: true }, { text: "Edited elsewhere", evidence: false }]);
  });

  it("makes no second draft when the bar leaves a project and comes back", () => {
    seed(stored("save"));
    const bar = mount();
    const other = new DraftStore(PROJECT);
    other.load(100);
    other.save([stored("save", { text: "Edited elsewhere" })]);
    bar.project = "/fake/other";
    bar.project = PROJECT;
    expect(texts(bar)).toEqual(["Edited elsewhere"]);
  });

  it("makes no second draft when a project change there was no room for is undone", () => {
    const bar = mountUnstored();
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Fake quota", "QuotaExceededError");
    });
    bar.project = "/fake/other";
    bar.project = PROJECT;
    full.mockRestore();
    expect(texts(bar)).toEqual(["Edited here"]);
  });

  it("keeps the text a project already has for a draft that moves to it with another", () => {
    seed(stored("save", { text: "Edited here" }));
    new DraftStore("/fake/other").save([stored("save", { text: "Edited elsewhere" })]);
    const bar = mount();
    bar.project = "/fake/other";
    const moved = () => new DraftStore("/fake/other").load(100).map((draft) => draft.text);
    expect(moved()).toEqual(["Edited elsewhere", "Edited here"]);
    expect(texts(bar)).toEqual(["Edited elsewhere", "Edited here"]);
    expect(storedIds()).toEqual([]);
  });

  it("sends the later drafts of a batch as another tab left them", async () => {
    seed(stored("save"), stored("lead"), stored("gone"));
    const bar = mount();
    let answer = () => {};
    const post = vi.mocked(DaemonConnection.prototype.sendFeedback).getMockImplementation()!;
    vi.mocked(DaemonConnection.prototype.sendFeedback).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return post(...args);
    });
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(DaemonConnection.prototype.sendFeedback).toHaveBeenCalledTimes(1));
    otherTab(stored("save"), stored("gone", { text: "Edited elsewhere" }));
    answer();
    await vi.waitFor(() => expect(bar.draftCount).toBe(0));
    expect(posts.map((each) => [each.draft.text, each.draft.batchSize])).toEqual([["Fake text of save", 3], ["Edited elsewhere", 2]]);
    expect(all(bar, "[data-role=drafts-error]")[0]!.hidden).toBe(true);
    expect(storedIds()).toEqual([]);
  });

  it("holds a draft once when the project it moves to already has it", () => {
    seed(stored("save"));
    new DraftStore("/fake/other").save([stored("save")]);
    const bar = mount();
    bar.project = "/fake/other";
    expect(texts(bar)).toEqual(["Fake text of save"]);
  });

  it("forgets a removed draft under its earlier project too, when storage had no room to move it", () => {
    seed(stored("save"), stored("lead"));
    const bar = mount();
    const other = draftsStorageKey("/fake/other");
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === other) throw new DOMException("Fake quota", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    bar.project = "/fake/other";
    expect(storedIds()).toEqual(["save", "lead"]);
    click(bar, "[data-role=draft-remove]");
    expect(storedIds()).toEqual(["lead"]);
    vi.mocked(Storage.prototype.setItem).mockRestore();
    click(bar, "[data-role=draft-remove]");
    expect(storedIds()).toEqual([]);
  });

  it("clears every earlier project once the tray is stored, after two moves storage had no room for", () => {
    seed(stored("save"));
    const bar = mount();
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith("iterbar:drafts:/fake/new")) throw new DOMException("Fake quota", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    bar.project = "/fake/new-1";
    bar.project = "/fake/new-2";
    full.mockRestore();
    add(bar, "lead", "Makes the bar store again");
    expect(storedIds()).toEqual([]);
    expect(new DraftStore("/fake/new-1").load(100)).toEqual([]);
    expect(new DraftStore("/fake/new-2").load(100)).toHaveLength(2);
    bar.project = PROJECT;
    expect(storedIds()).toHaveLength(2);
  });

  it("ignores a corrupt stored value without an error", () => {
    localStorage.setItem(KEY, "{corrupt");
    const bar = mount();
    expect(bar.draftCount).toBe(0);
    add(bar, "save", "Works");
    expect(storedIds()).toHaveLength(1);
  });
});
