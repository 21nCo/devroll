// @vitest-environment jsdom
import { idSchema, SCHEMA_VERSION, type Feedback, type FeedbackDraft } from "@iterbar/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonConnection } from "./connection.js";
import {
  DraftStore, draftsStorageKey, MAX_DRAFT_AGE_MS, MAX_DRAFT_MARK_AGE_MS, MAX_STORED_DRAFTS_LENGTH, RESTORED_SCREENSHOT_REASON, type StoredDraft,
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
/** Whether this is a removal mark, with exactly the stored mark fields. */
const isMark = (item: object) => {
  const { id, goneAt, revision } = item as { id?: unknown; goneAt?: unknown; revision?: unknown };
  return Object.keys(item).sort().join() === "goneAt,id,revision" && idSchema.safeParse(id).success &&
    Number.isFinite(goneAt) && typeof revision === "string" && /^[a-z0-9_-]{0,128}$/.test(revision);
};
/** The stored drafts, and the ids of the ones that left a mark. */
const draftEntries = () => entries().filter((item) => !isMark(item));
const draftIds = () => draftEntries().map(({ id }) => id);
const marked = () => entries().filter(isMark).map(({ id }) => id);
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

  describe("the mark of a draft that was sent or removed", () => {
    const leave = (store: DraftStore, drafts: StoredDraft[], ...departed: StoredDraft[]) =>
      store.save(drafts, { left: new Map(departed.map((draft) => [draft.id, { ...draft, sent: false }])) });

    it("holds its id and when it went, and nothing of what it said", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const store = new DraftStore(PROJECT);
      store.save([stored("a", { evidence: true }), stored("b")]);
      vi.advanceTimersByTime(1000);
      leave(store, [stored("b")], stored("a", { evidence: true }));
      expect(entries()).toEqual([{ ...stored("b"), createdAt: Date.UTC(2026, 0, 1) }, { id: "a", revision: "attempt-", goneAt: Date.UTC(2026, 0, 1) + 1000 }]);
      expect(store.knows("a")).toBe(false);
      expect(load()).toEqual([stored("b")]);
    });

    it("withdraws the draft from a tab that has it, however old it is, but not a text that was edited there", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      seed(stored("a", { evidence: true }));
      const [one, two] = [new DraftStore(PROJECT), new DraftStore(PROJECT)];
      one.load(100);
      two.load(100);
      leave(one, [], stored("a", { evidence: true }));
      vi.advanceTimersByTime(MAX_DRAFT_AGE_MS + 1);
      const mine = stored("a", { evidence: true });
      expect(two.sync([mine])).toEqual([]);
      expect([...DraftStore.lost([mine], [two]).gone]).toEqual(["a"]);
      const edited = { ...mine, text: "Edited here", attemptId: "attempt-edited" };
      expect(DraftStore.lost([edited], [two])).toMatchObject({ gone: new Set(), bare: [{ text: "Edited here", evidence: false }] });
      // Stored under the same id, that text is a draft like any other, and the mark stays for a tab that has the first text.
      const three = new DraftStore(PROJECT);
      localStorage.setItem(KEY, JSON.stringify([{ ...mine, createdAt: Date.UTC(2026, 0, 1) }]));
      vi.setSystemTime(Date.UTC(2026, 0, 1));
      three.load(100);
      localStorage.setItem(KEY, JSON.stringify([{ id: "a", revision: "attempt-", goneAt: Date.UTC(2026, 0, 1) }]));
      vi.setSystemTime(Date.UTC(2026, 0, 9));
      two.save([edited]);
      expect(draftIds()).toEqual(["a"]);
      expect(marked()).toEqual(["a"]);
      expect(two.sync([edited])).toEqual([edited]);
      // Another save drops the edited text once it is too old in turn: the third tab still finds out about the first.
      vi.advanceTimersByTime(MAX_DRAFT_AGE_MS + 1);
      seed(stored("b"));
      expect(draftIds()).toEqual(["b"]);
      expect(three.sync([mine])).toEqual([]);
      expect([...DraftStore.lost([mine], [three]).gone]).toEqual(["a"]);
      expect(DraftStore.lost([edited], [two]).gone.size).toBe(0);
    });

    it("is kept for 30 days, and goes with the next save after that", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const store = new DraftStore(PROJECT);
      store.save([stored("a")]);
      leave(store, [], stored("a"));
      vi.advanceTimersByTime(MAX_DRAFT_MARK_AGE_MS);
      store.save([stored("b")]);
      expect(marked()).toEqual(["a"]);
      vi.advanceTimersByTime(1);
      store.save([stored("b"), stored("c")]);
      expect(marked()).toEqual([]);
      expect(MAX_DRAFT_MARK_AGE_MS).toBeGreaterThan(MAX_DRAFT_AGE_MS);
    });

    it("is left next to another tab's text of the draft, but not by a draft that moves away or was never stored", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const store = new DraftStore(PROJECT);
      store.save([stored("moved"), stored("theirs")]);
      const other = new DraftStore(PROJECT);
      other.load(100);
      const edited = stored("theirs", { text: "Edited elsewhere", attemptId: "attempt-edited" });
      other.save([stored("moved"), edited]);
      vi.advanceTimersByTime(1000);
      leave(store, [], stored("theirs"), stored("never-stored"));
      const [theirs, mark] = entries();
      expect(entries()).toHaveLength(2);
      expect(theirs).toMatchObject({ id: "theirs", text: "Edited elsewhere" });
      expect(mark).toEqual({ id: "theirs", goneAt: expect.any(Number), revision: "attempt-theirs" });
      expect(other.sync([edited])).toEqual([edited]);
    });

    it("is kept for 30 days from the removal, also when another project has an older edit of the draft", () => {
      const day = 24 * 60 * 60 * 1000;
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const [one, three] = [new DraftStore(PROJECT), new DraftStore(PROJECT)];
      one.save([stored("a")]);
      three.load(100);
      vi.setSystemTime(Date.UTC(2026, 0, 1) + 8 * day);
      const other = new DraftStore("/fake/other");
      const edited = stored("a", { text: "Edited elsewhere", attemptId: "attempt-edited" });
      other.save([edited]);
      vi.setSystemTime(Date.UTC(2026, 0, 1) + 35 * day);
      leave(one, [], stored("a"));
      vi.advanceTimersByTime(MAX_DRAFT_MARK_AGE_MS);
      expect([...DraftStore.lost([stored("a")], [three]).gone]).toEqual(["a"]);
      expect(three.sync([stored("a")])).toEqual([]);
      // The edited text is not what was removed, also once it is no longer stored.
      localStorage.setItem(draftsStorageKey("/fake/other"), "[]");
      expect(DraftStore.lost([edited], [other]).gone.size).toBe(0);
      expect(other.sync([edited])).toEqual([edited]);
      vi.advanceTimersByTime(1);
      expect(DraftStore.lost([stored("a")], [three]).gone.size).toBe(0);
    });

    it("makes room for a live draft by dropping the oldest stored mark first", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const now = Date.now();
      localStorage.setItem(KEY, JSON.stringify([{ id: "b", revision: "attempt-b", goneAt: now }, { id: "a", revision: "attempt-a", goneAt: now - 1 }]));
      const size = JSON.stringify([{ ...stored("c"), createdAt: now }, entries()[0]]).length;
      const live = stored("c", { pageUrl: PAGE.padEnd(PAGE.length + MAX_STORED_DRAFTS_LENGTH - size, "x") });
      expect(new DraftStore(PROJECT).save([live])).toBe(true);
      expect(load()).toEqual([live]);
      expect(marked()).toEqual(["b"]);
    });

    function limitOriginStorage(limit: number) {
      const setItem = Storage.prototype.setItem;
      return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
        const used = Object.entries(this).reduce((size, [name, item]) => name === key ? size : size + name.length + String(item).length, 0);
        if (used + key.length + value.length > limit) throw new DOMException("Fake quota", "QuotaExceededError");
        setItem.call(this, key, value);
      });
    }

    it("reloads a new draft after marks in another project filled the origin quota", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const other = new DraftStore("/fake/other");
      const otherKey = draftsStorageKey(other.project);
      const unreadableKey = draftsStorageKey("/fake/unreadable");
      const gone = stored("gone");
      const theirs = stored("theirs", { text: 'Keep the "brackets [,]" and comma, here' });
      const ours = stored("ours");
      other.save([gone, theirs]);
      leave(other, [theirs], gone);
      const [, mark] = JSON.parse(localStorage.getItem(otherKey)!);
      const retained = [{ ...theirs, createdAt: Date.now(), extra: "older format" }, "untouched"];
      localStorage.setItem(otherKey, JSON.stringify([...retained, mark], null, 2));
      localStorage.setItem(unreadableKey, "not JSON");
      const ourLength = JSON.stringify([{ ...ours, createdAt: Date.now() }]).length;
      limitOriginStorage(otherKey.length + JSON.stringify(retained).length + unreadableKey.length + "not JSON".length + KEY.length + ourLength);
      new DraftStore(PROJECT).save([ours]);
      expect({ reloaded: load(), other: JSON.parse(localStorage.getItem(otherKey)!), unreadable: localStorage.getItem(unreadableKey) })
        .toEqual({ reloaded: [ours], other: retained, unreadable: "not JSON" });
    });

    it("reloads a new draft after replaced revisions in another project filled the origin quota", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const other = new DraftStore("/fake/other");
      const otherKey = draftsStorageKey(other.project);
      const theirs = stored("theirs", { evidence: true });
      const ours = stored("ours");
      other.save([{ ...theirs, superseded: Array.from({ length: 8 }, (_, i) => `attempt-old-${i}`) }]);
      const entryLength = (draft: StoredDraft) => JSON.stringify([{ ...draft, createdAt: Date.now() }]).length;
      limitOriginStorage(otherKey.length + entryLength(theirs) + KEY.length + entryLength(ours));
      new DraftStore(PROJECT).save([ours]);
      expect({ reloaded: load(), other: new DraftStore(other.project).load(100) }).toEqual({ reloaded: [ours], other: [theirs] });
    });

    it("restores another project's list when the text still cannot fit and the other tab has nothing to write", () => {
      const other = new DraftStore("/fake/other");
      const otherKey = draftsStorageKey(other.project);
      const draft = stored("theirs", { superseded: ["attempt-original"] });
      other.save([draft]);
      const raw = localStorage.getItem(otherKey);
      const writes = limitOriginStorage(otherKey.length + raw!.length);
      expect(new DraftStore(PROJECT).save([stored("ours")])).toBe(false);
      expect(localStorage.getItem(otherKey)).toBe(raw);
      writes.mockClear();
      expect(other.save(other.sync([draft]))).toBe(true);
      expect(writes).not.toHaveBeenCalled();
    });

    it("keeps the tray unchanged when another project reclaims its revision history", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const store = new DraftStore(PROJECT);
      const text = stored("held", { evidence: true });
      const draft = { ...text, superseded: ["attempt-earlier"] };
      store.save([draft]);
      localStorage.setItem(KEY, JSON.stringify([{ ...text, createdAt: Date.now() }]));
      const tray = store.sync([draft]);
      expect(tray).toEqual([draft]);
      expect(store.save(tray)).toBe(true);
      expect(load()).toEqual([draft]);
    });

    it("reloads a new draft even when a removal in the same turn leaves too many marks", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const store = new DraftStore(PROJECT);
      store.save([stored("gone")]);
      const gone = stored("gone", { superseded: Array.from({ length: 8 }, (_, i) => `attempt-old-${i}`) });
      const live = stored("live");
      limitOriginStorage(KEY.length + JSON.stringify([{ ...live, createdAt: Date.now() }]).length);
      leave(store, [live], gone);
      expect({ reloaded: load(), marks: marked() }).toEqual({ reloaded: [live], marks: [] });
    });

    it("writes a pending removal mark when space is available after the new text was stored", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const store = new DraftStore(PROJECT);
      const gone = stored("gone", { superseded: Array.from({ length: 8 }, (_, i) => `attempt-old-${i}`) });
      store.save([gone]);
      const live = stored("live");
      const quota = limitOriginStorage(KEY.length + JSON.stringify([{ ...live, createdAt: Date.now() }]).length);
      leave(store, [live], gone);
      expect(store.unmarked(new Map())).toEqual(["gone"]);
      quota.mockRestore();
      store.save([live]);
      expect({ reloaded: load(), marks: marked(), pending: store.unmarked(new Map()) })
        .toEqual({ reloaded: [live], marks: Array(9).fill("gone"), pending: [] });
    });

    it("reloads a longer edit whose revision history alone did not fit", () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      const store = new DraftStore(PROJECT);
      const initial = stored("edited");
      store.save([initial]);
      const longer = stored("edited", { text: "Edited to a longer version of the original text", attemptId: "attempt-longer" });
      const edit = { ...longer, superseded: [initial.attemptId] };
      const quota = limitOriginStorage(KEY.length + JSON.stringify([{ ...longer, createdAt: Date.now() }]).length);
      store.save([edit]);
      expect(load()).toEqual([longer]);
      expect(store.sync([edit])).toEqual([edit]);
      quota.mockRestore();
      store.save([edit]);
      expect(load()).toEqual([edit]);
    });

    it("takes no more room than the stored list may have, and waits when there is none", () => {
      const store = new DraftStore(PROJECT);
      store.save([stored("a"), stored("b")]);
      const at = { createdAt: Date.now() };
      const base = JSON.stringify([{ ...stored("b"), ...at }]).length;
      const pageUrl = (length: number) => `${PAGE}${"x".repeat(length)}`;
      // The list is full, and the draft that went is not in it any more: there is no room for its mark.
      localStorage.setItem(KEY, JSON.stringify([{ ...stored("b", { pageUrl: pageUrl(MAX_STORED_DRAFTS_LENGTH - base) }), ...at }]));
      expect(localStorage.getItem(KEY)).toHaveLength(MAX_STORED_DRAFTS_LENGTH);
      const full = load();
      expect(leave(store, full, stored("a"))).toBe(false);
      expect(store.knows("a")).toBe(true);
      expect(marked()).toEqual([]);
      expect(localStorage.getItem(KEY)!.length).toBeLessThanOrEqual(MAX_STORED_DRAFTS_LENGTH);
      localStorage.setItem(KEY, JSON.stringify([{ ...stored("b"), ...at }]));
      leave(store, [stored("b")], stored("a"));
      expect(marked()).toEqual(["a"]);
    });

    it("is ignored when it is malformed", () => {
      const goneAt = Date.now();
      localStorage.setItem(KEY, JSON.stringify([
        { id: "Not an id", goneAt, revision: "attempt-a" }, { id: "a" }, { id: "b", goneAt: "now", revision: "attempt-b" },
        { goneAt }, { id: "e", goneAt, revision: "Not an attempt" }, { id: "good", goneAt, revision: "attempt-good" },
        { ...stored("c"), createdAt: goneAt },
      ]));
      new DraftStore(PROJECT).save([stored("d")]);
      expect(draftIds()).toEqual(["c", "d"]);
      expect(marked()).toEqual(["good"]);
    });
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
    expect(draftIds()).toEqual([]);
    expect(marked()).toEqual(["save", "gone"]);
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
    expect(draftIds()).toEqual(["lead"]);
    expect(marked()).toEqual(["save"]);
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
    expect(draftEntries().map((entry) => entry.text)).toEqual(["Edited elsewhere"]);
    expect(marked()).toEqual([]);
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
    const typed = storedIds();
    click(bar, "[data-role=draft-remove]");
    expect(bar.draftCount).toBe(0);
    expect(draftIds()).toEqual([]);
    expect(typed).toHaveLength(1);
    expect(marked()).toEqual(typed);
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
    expect(draftEntries().map((entry) => entry.text)).toEqual(["Edited elsewhere", "Edited here"]);
    expect(marked()).toEqual([]);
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
    const draftTexts = () => draftEntries().map((entry) => entry.text);

    it("keeps that edit, and an edit here that had no room, when a different draft is removed", () => {
      const bar = mountUnstored(stored("lead"));
      editElsewhere();
      all(bar, "[data-role=draft-remove]")[1]!.click();
      expect(draftTexts()).toEqual(["Edited elsewhere"]);
      expect(marked()).toEqual(["lead"]);
      expect(texts(bar)).toEqual(["Edited here"]);
      tell();
      expect(texts(bar)).toEqual(["Edited elsewhere", "Edited here"]);
      expect(draftTexts()).toEqual(["Edited elsewhere", "Edited here"]);
      expect(marked()).toEqual(["lead"]);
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
    expect(draftEntries().map((entry) => entry.text)).toEqual(["Edited here"]);
    expect(marked()).toEqual(["lead"]);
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
    expect(draftEntries()).toEqual([]);
    expect(marked()).toEqual(["lead"]);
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
    expect(draftIds()).toEqual([]);
    expect(marked()).toEqual(["save", "gone"]);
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
    expect(draftIds()).toEqual(["lead"]);
    expect(marked()).toEqual(["save"]);
    vi.mocked(Storage.prototype.setItem).mockRestore();
    click(bar, "[data-role=draft-remove]");
    expect(draftIds()).toEqual([]);
    expect(marked()).toEqual(["save", "lead"]);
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
