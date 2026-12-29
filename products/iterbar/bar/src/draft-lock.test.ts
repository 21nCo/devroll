// @vitest-environment jsdom
import { idSchema, SCHEMA_VERSION, type Feedback } from "@iterbar/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonConnection, DaemonRequestError } from "./connection.js";
import { attemptWithoutEvidence, DRAFTS_STORAGE_KEY, DraftStore, draftsStorageKey, inDraftsTurn, localId, MAX_DRAFT_AGE_MS, MAX_STORED_DRAFTS_LENGTH, wasSent, withSentAttempts, type StoredDraft } from "./draft-persistence.js";
import { mountIterbarBar, type IterbarBarElement } from "./element.js";

const PROJECT = "/fake/project";
const KEY = draftsStorageKey(PROJECT);

function stored(id: string, overrides: Partial<StoredDraft> = {}): StoredDraft {
  return {
    id, text: `Fake text of ${id}`, attemptId: `attempt-${id}`, evidence: false,
    target: { selector: `#${id}`, textExcerpt: `Fake ${id}`, boundingBox: { x: 1, y: 2, width: 3, height: 4 }, sourceLocation: null },
    pageUrl: "http://localhost:3000/", activeVariants: [], ...overrides,
  };
}

const entries = () => JSON.parse(localStorage.getItem(KEY) ?? "[]") as StoredDraft[];
const storedTexts = () => entries().map((entry) => entry.text);
/** Whether this is a removal mark, with exactly the stored mark fields. */
const isMark = (item: object) => {
  const { id, goneAt, revision } = item as { id?: unknown; goneAt?: unknown; revision?: unknown };
  return Object.keys(item).sort().join() === "goneAt,id,revision" && idSchema.safeParse(id).success &&
    Number.isFinite(goneAt) && typeof revision === "string" && /^[a-z0-9_-]{0,128}$/.test(revision);
};
/** The stored drafts, and the ids of the ones that left a mark. */
const drafts = () => entries().filter((item) => !isMark(item));
const marked = () => entries().filter(isMark).map(({ id }) => id);
const seed = (...drafts: StoredDraft[]) => new DraftStore(PROJECT).save(drafts);

/** Another tab, in a turn of its own that is running now, loads the stored drafts and stores what `change` makes of them. */
function otherTab(change: (drafts: StoredDraft[]) => StoredDraft[]): void {
  const other = new DraftStore(PROJECT);
  other.save(change(other.load(100)));
}

/** `navigator.locks` as far as the bar uses it: grants one request at a time, in order, and never at once. */
class FakeLocks {
  readonly names: string[] = [];
  #last: Promise<unknown> = Promise.resolve();
  /** The requests granted or waiting. */
  #open = 0;
  /** Whether a request has the lock now. */
  held = false;

  request(name: string, ...rest: [work: () => unknown] | [options: { ifAvailable: true }, work: (lock: object | null) => unknown]): Promise<unknown> {
    this.names.push(name);
    if (rest.length === 2 && this.#open > 0) return Promise.resolve(null).then(rest[1]);
    this.#open += 1;
    const work = rest.length === 2 ? () => rest[1]({ name }) : rest[0];
    const done = this.#last.then(() => {
      this.held = true;
      return work();
    }).finally(() => {
      this.held = false;
      this.#open -= 1;
    });
    this.#last = done.catch(() => {});
    return done;
  }

  /** Another tab takes the lock; returns what lets go of it and waits until every request made by then is done. */
  async hold(): Promise<() => Promise<void>> {
    let free = () => {};
    const held = new Promise<void>((resolve) => {
      free = resolve;
    });
    await new Promise<void>((granted) => {
      void this.request("another tab", () => {
        granted();
        return held;
      });
    });
    return async () => {
      free();
      await this.idle();
    };
  }

  async idle(): Promise<void> {
    await this.request("test", () => {});
  }
}

/** Locks that can also be asked for, as a browser's can: one a tab holds to say that it sent a draft is not in line with the turns. */
class QueriedLocks extends FakeLocks {
  readonly sent = new Set<string>();

  override request(name: string, ...rest: [work: () => unknown] | [options: { ifAvailable: true }, work: (lock: object | null) => unknown]): Promise<unknown> {
    if (!name.startsWith("iterbar:sent:")) return super.request(name, ...rest);
    this.sent.add(name);
    return Promise.resolve(rest.at(-1) as () => unknown).then((work) => work()).finally(() => this.sent.delete(name));
  }

  query = (): Promise<LockManagerSnapshot> => Promise.resolve({ held: [...this.sent].map((name) => ({ name })), pending: [] });
}

function useLocks(value: unknown): void {
  Object.defineProperty(navigator, "locks", { configurable: true, value });
}

let locks: FakeLocks;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  locks = new FakeLocks();
  useLocks(locks);
});

afterEach(async () => {
  document.body.replaceChildren();
  await locks.idle();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "locks");
});

describe("inDraftsTurn", () => {
  it("keeps the drafts and the text of two tabs that save at the same moment", async () => {
    seed(stored("a", { text: "old" }));
    const [one, two] = [new DraftStore(PROJECT), new DraftStore(PROJECT)];
    one.load(9);
    two.load(9);
    const trayOne = [stored("a", { text: "old" }), stored("b", { text: "new in tab one" })];
    const trayTwo = [stored("a", { text: "typed in tab two", attemptId: "attempt-two" }), stored("c", { text: "new in tab two" })];
    // Between tab one's read and its write, tab two saves.
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(function (this: Storage, key, value) {
      inDraftsTurn(() => two.save(trayTwo));
      set.call(this, key, value);
    });
    inDraftsTurn(() => one.save(trayOne));
    await locks.idle();
    await locks.idle();
    const all = ["typed in tab two", "new in tab one", "new in tab two"];
    expect(storedTexts()).toEqual(all);

    // Both tabs are told, and store what they hold then.
    const [nowOne, nowTwo] = [one.sync(trayOne), two.sync(trayTwo)];
    expect(nowOne.map((draft) => draft.text)).toEqual(["typed in tab two", "new in tab one"]);
    expect(nowTwo.map((draft) => draft.text)).toEqual(["typed in tab two", "new in tab two"]);
    inDraftsTurn(() => one.save(nowOne));
    inDraftsTurn(() => two.save(nowTwo));
    await locks.idle();
    expect(storedTexts()).toEqual(all);
  });

  it("does not run work again that failed in its turn, and reports the error", () => {
    const failure = new Error("Fake failure");
    const work = vi.fn(() => {
      throw failure;
    });
    let report: ((error: unknown) => void) | undefined;
    useLocks({
      request: (_name: string, run: () => void) => {
        expect(run).toThrow(failure);
        return { catch: (handler: (error: unknown) => void) => void (report = handler) };
      },
    });
    inDraftsTurn(work);
    expect(() => report!(failure)).toThrow(failure);
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe("the bar's tray", () => {
  let posts: string[];

  beforeAll(() => {
    // jsdom lays nothing out, and has no CSS.escape (the ids here need no escaping).
    (globalThis as { CSS?: unknown }).CSS ??= { escape: (value: string) => value };
    Element.prototype.checkVisibility = () => true;
    Element.prototype.scrollIntoView = () => {};
  });

  beforeEach(() => {
    posts = [];
    vi.spyOn(DaemonConnection.prototype, "start").mockImplementation(() => {});
    vi.spyOn(DaemonConnection.prototype, "sendFeedback").mockImplementation(async (draft) => {
      posts.push(draft.text ?? "");
      const now = new Date().toISOString();
      return {
        ...draft, schemaVersion: SCHEMA_VERSION, id: `fake-${posts.length}`, status: "open", screenshot: null, evidence: null, replies: [],
        createdAt: now, updatedAt: now,
      } as unknown as Feedback;
    });
    document.body.innerHTML = '<button id="save">Save</button><p id="lead">Lead</p>';
  });

  const mount = (evidence = false) =>
    mountIterbarBar({ project: PROJECT, evidence, daemonUrl: "http://127.0.0.1:4555", token: "0".repeat(64) });

  async function mounted(evidence = false): Promise<IterbarBarElement> {
    const bar = mount(evidence);
    await locks.idle();
    return bar;
  }

  const all = (bar: IterbarBarElement, selector: string) => [...bar.shadowRoot!.querySelectorAll<HTMLElement>(selector)];
  const click = (bar: IterbarBarElement, selector: string) => all(bar, selector)[0]!.click();
  const texts = (bar: IterbarBarElement) => all(bar, ".draft p.draft-text").map((element) => element.textContent);
  const leavePage = () => window.dispatchEvent(new Event("pagehide"));

  /** Types `text` into the bar's text box with `role`, over what it holds. */
  function type(bar: IterbarBarElement, role: "composer-text" | "draft-text", text: string): HTMLTextAreaElement {
    const box = all(bar, `[data-role=${role}]`)[0] as HTMLTextAreaElement;
    box.value = text;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    return box;
  }

  /** A click of the user's own (trusted) on `target`: only such a one picks, and jsdom cannot make it. */
  const trustedClick = (target: HTMLElement) => ({
    type: "click", button: 0, isTrusted: true, target, composedPath: () => [target], preventDefault: () => {}, stopImmediatePropagation: () => {},
  });

  function add(bar: IterbarBarElement, id: string, text: string): void {
    const listen = vi.spyOn(window, "addEventListener");
    bar.commentMode = true;
    // The picker's own listener gets the click directly.
    const pick = listen.mock.calls.find(([name]) => name === "click")![1] as unknown as (event: object) => void;
    listen.mockRestore();
    pick(trustedClick(document.getElementById(id)!));
    type(bar, "composer-text", text).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    bar.commentMode = false;
  }

  function edit(bar: IterbarBarElement, text: string): void {
    click(bar, "[data-role=draft-edit]");
    (all(bar, "[data-role=draft-text]")[0] as HTMLTextAreaElement).value = text;
    click(bar, "[data-role=draft-save]");
  }

  it("stores added drafts once the lock is free, in one turn, with what another tab stored meanwhile", async () => {
    const bar = await mounted();
    const release = await locks.hold();
    locks.names.length = 0;
    add(bar, "save", "Added here");
    add(bar, "lead", "Added here too");
    expect(locks.names).toEqual([DRAFTS_STORAGE_KEY]);
    expect(texts(bar)).toEqual(["Added here", "Added here too"]);
    expect(entries()).toEqual([]);
    otherTab(() => [stored("other")]);
    await release();
    expect(storedTexts()).toEqual(["Fake text of other", "Added here", "Added here too"]);
  });

  it("stores a waiting draft when the page closes, and not a second time when the lock is free", async () => {
    const bar = await mounted();
    const release = await locks.hold();
    add(bar, "save", "Added right before a reload");
    leavePage();
    expect(storedTexts()).toEqual(["Added right before a reload"]);
    localStorage.removeItem(KEY);
    await release();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("stores a waiting draft when the page closes before the stored ones were restored", async () => {
    seed(stored("lead"));
    const release = await locks.hold();
    const bar = mount();
    add(bar, "save", "Added early");
    expect(texts(bar)).toEqual(["Added early"]);
    leavePage();
    expect(storedTexts()).toEqual(["Fake text of lead", "Added early"]);
    await release();
    expect(texts(bar)).toEqual(["Fake text of lead", "Added early"]);
    expect(storedTexts()).toEqual(["Fake text of lead", "Added early"]);
  });

  it("stores a waiting draft when the page closes after the bar was removed", async () => {
    const bar = await mounted();
    const release = await locks.hold();
    add(bar, "save", "Added before the bar went");
    bar.remove();
    leavePage();
    expect(storedTexts()).toEqual(["Added before the bar went"]);
    await release();
  });

  it("stores both texts of a draft when the page closes before an edit that another tab overtook is stored", async () => {
    seed(stored("save"), stored("lead"));
    const bar = await mounted();
    const release = await locks.hold();
    edit(bar, "Edited here");
    otherTab(([draft, ...rest]) => [{ ...draft!, text: "Edited elsewhere", attemptId: "attempt-elsewhere" }, ...rest]);
    leavePage();
    const both = ["Edited elsewhere", "Fake text of lead", "Edited here"];
    expect(storedTexts()).toEqual(both);
    await release();
    expect(storedTexts()).toEqual(both);

    // The page came back after all: the tray settles it, and the edit is stored once.
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    await locks.idle();
    expect(texts(bar)).toEqual(["Edited elsewhere", "Edited here", "Fake text of lead"]);
    expect([...storedTexts()].sort()).toEqual([...both].sort());
  });

  it.each([
    ["the page closes after the turn, before the bar is told", () => {}, leavePage],
    ["the bar was removed before the turn", (bar: IterbarBarElement) => bar.remove(), () => {}],
    ["the bar is removed after the turn, before it is told", () => {}, (bar: IterbarBarElement) => bar.remove()],
  ])("stores both texts of a draft when %s", async (_name, before, after) => {
    seed(stored("save"));
    const bar = await mounted();
    const release = await locks.hold();
    edit(bar, "Edited here");
    otherTab(([draft]) => [{ ...draft!, text: "Edited elsewhere", attemptId: "attempt-elsewhere" }]);
    before(bar);
    await release();
    after(bar);
    await locks.idle();
    expect(storedTexts()).toEqual(["Edited elsewhere", "Edited here"]);
    expect(texts(await mounted())).toEqual(["Edited elsewhere", "Edited here"]);
  });

  it("keeps the saved and the typed text of a draft whose editor is open when the page closes", async () => {
    seed(stored("save"));
    const bar = await mounted();
    const release = await locks.hold();
    edit(bar, "Edited here");
    click(bar, "[data-role=draft-edit]");
    type(bar, "draft-text", "Edited here, and on");
    otherTab(([draft]) => [{ ...draft!, text: "Edited elsewhere", attemptId: "attempt-elsewhere" }]);
    leavePage();
    expect(storedTexts()).toEqual(["Edited elsewhere", "Edited here", "Edited here, and on"]);
    // The page came back: cancelling the edit drops only what was not saved.
    click(bar, "[data-role=draft-cancel]");
    await release();
    expect(texts(bar)).toEqual(["Edited elsewhere", "Edited here"]);
    expect(marked()).toEqual([]);
    expect(drafts().map((entry) => entry.text)).toEqual(["Edited elsewhere", "Edited here"]);
  });

  it.each([
    ["the bar is told", () => void window.dispatchEvent(new StorageEvent("storage", { key: KEY }))],
    ["the page closes", leavePage],
  ])("keeps evidence off both texts of a draft another tab removed it from when %s", async (_name, settle) => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    const release = await locks.hold();
    edit(bar, "Edited here");
    const attempt = "attempt-elsewhere";
    otherTab(([draft]) => [{ ...draft!, text: "Edited elsewhere", evidence: false, attemptId: attempt }]);
    settle();
    await release();
    expect(entries()).toMatchObject([{ text: "Edited elsewhere", evidence: false, attemptId: attempt }, { text: "Edited here", evidence: false }]);
    expect(all(bar, "[data-role=draft-evidence-remove]")).toHaveLength(0);
  });

  it.each([
    ["removed", () => [], ["Edited elsewhere"]],
    ["edited", (kept: StoredDraft) => [{ ...kept, text: "Edited again elsewhere", attemptId: "attempt-again" }], ["Edited elsewhere", "Edited again elsewhere"]],
  ])("follows another tab that %s the text kept when the page closed, should the page come back", async (_name, change, left) => {
    seed(stored("save"));
    const bar = await mounted();
    const release = await locks.hold();
    edit(bar, "Edited here");
    otherTab(([draft]) => [{ ...draft!, text: "Edited elsewhere", attemptId: "attempt-elsewhere" }]);
    leavePage();
    await release();
    otherTab(([theirs, kept]) => [theirs!, ...change(kept!)]);
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    await locks.idle();
    expect(texts(bar)).toEqual(left);
    expect(storedTexts()).toEqual(left);
  });

  it.each([
    ["the page closes", leavePage],
    ["the bar is removed", (bar: IterbarBarElement) => bar.remove()],
  ])("sends its own text once, and keeps another tab's, when %s during Send all", async (_name, leave) => {
    seed(stored("save"));
    const bar = await mounted();
    const release = await locks.hold();
    edit(bar, "Edited here");
    let answer = () => {};
    const post = vi.mocked(DaemonConnection.prototype.sendFeedback).getMockImplementation()!;
    vi.mocked(DaemonConnection.prototype.sendFeedback).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return post(...args);
    });
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(DaemonConnection.prototype.sendFeedback).toHaveBeenCalledTimes(1));
    otherTab(([draft]) => [{ ...draft!, text: "Edited elsewhere", attemptId: "attempt-elsewhere" }]);
    leave(bar);
    await release();
    expect(storedTexts()).toEqual(["Edited elsewhere", "Edited here"]);
    const { id: sent } = entries()[1]!;
    answer();
    await vi.waitFor(() => expect(bar.draftCount).toBe(1));
    await locks.idle();
    expect(posts).toEqual(["Edited here"]);
    expect(marked()).toEqual([sent]);
    expect(drafts().map((entry) => entry.text)).toEqual(["Edited elsewhere"]);
  });

  it.each([
    ["removes the draft and the page closes", () => [], leavePage],
    ["removes the draft and the bar is removed", () => [], (bar: IterbarBarElement) => bar.remove()],
    ["changes its text back and the page closes", (draft: StoredDraft) => [draft], leavePage],
    ["changes its text back and the bar is removed", (draft: StoredDraft) => [draft], (bar: IterbarBarElement) => bar.remove()],
  ])("stores an edit another tab overtook when that tab then %s before the bar is told", async (_name, change, leave) => {
    const before = stored("save");
    seed(before);
    const bar = await mounted();
    const release = await locks.hold();
    edit(bar, "Edited here");
    otherTab(([draft]) => [{ ...draft!, text: "Edited elsewhere", attemptId: "attempt-elsewhere" }]);
    await release();
    expect(storedTexts()).toEqual(["Edited elsewhere"]);
    otherTab(() => change(before));
    leave(bar);
    await locks.idle();
    expect(storedTexts()).toEqual(["Edited here"]);
    expect(texts(await mounted())).toEqual(["Edited here"]);
  });

  it.each([
    ["the page closes", leavePage],
    ["the bar is removed", (bar: IterbarBarElement) => bar.remove()],
  ])("stores an edit another tab overtook, and then removed, when %s during Send all", async (_name, leave) => {
    seed(stored("save"), stored("lead"));
    const bar = await mounted();
    const release = await locks.hold();
    edit(bar, "Edited here");
    vi.mocked(DaemonConnection.prototype.sendFeedback).mockImplementationOnce(() => new Promise(() => {}));
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(DaemonConnection.prototype.sendFeedback).toHaveBeenCalledTimes(1));
    otherTab(([draft, ...rest]) => [{ ...draft!, text: "Edited elsewhere", attemptId: "attempt-elsewhere" }, ...rest]);
    await release();
    expect(storedTexts()).toEqual(["Edited elsewhere", "Fake text of lead"]);
    otherTab(([, ...rest]) => rest);
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    leave(bar);
    await locks.idle();
    expect([...storedTexts()].sort()).toEqual(["Edited here", "Fake text of lead"]);
  });

  const told = () => void window.dispatchEvent(new StorageEvent("storage", { key: KEY }));

  it.each([
    ["the page closes", leavePage],
    ["the bar is removed", (bar: IterbarBarElement) => bar.remove()],
    ["the bar is told late", told],
  ])("keeps evidence off an edit when the tab that removed it then removes the draft, and %s", async (_name, settle) => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    const release = await locks.hold();
    edit(bar, "Edited here");
    otherTab(([draft]) => [{ ...draft!, text: "Edited elsewhere", evidence: false, attemptId: "attempt-elsewhere" }]);
    await release();
    expect(all(bar, "[data-role=draft-evidence-remove]")).toHaveLength(0);
    otherTab(() => []);
    settle(bar);
    await locks.idle();
    expect(entries()).toMatchObject([{ text: "Edited here", evidence: false }]);
    // Not the attempt that may have been filed with the evidence.
    expect(["attempt-save", "attempt-elsewhere"]).not.toContain(entries()[0]!.attemptId);
  });

  it.each([
    ["the save's turn came", true, "the page closes", leavePage],
    ["the save's turn came", true, "the bar is removed", (bar: IterbarBarElement) => bar.remove()],
    ["the bar was told", false, "the page closes", leavePage],
    ["the bar was told", false, "the bar is removed", (bar: IterbarBarElement) => bar.remove()],
  ])("keeps evidence off an edit during Send all, once %s (%s), when the draft is then removed elsewhere and %s", async (_name, turn, _leaving, leave) => {
    seed(stored("lead"), stored("save", { evidence: true }));
    const bar = await mounted(true);
    let release = await locks.hold();
    const editor = all(bar, "[data-role=draft-edit]")[1]!;
    editor.click();
    (all(bar, "[data-role=draft-text]")[0] as HTMLTextAreaElement).value = "Edited here";
    click(bar, "[data-role=draft-save]");
    vi.mocked(DaemonConnection.prototype.sendFeedback).mockImplementationOnce(() => new Promise(() => {}));
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(DaemonConnection.prototype.sendFeedback).toHaveBeenCalledTimes(1));
    otherTab(([lead, draft]) => [lead!, { ...draft!, text: "Edited elsewhere", evidence: false, attemptId: "attempt-elsewhere" }]);
    if (turn) {
      await release();
      release = async () => {};
    } else told();
    otherTab(([lead]) => [lead!]);
    told();
    leave(bar);
    await release();
    await locks.idle();
    const kept = entries().find(({ text }) => text === "Edited here");
    expect(kept).toMatchObject({ evidence: false });
    expect(["attempt-save", "attempt-elsewhere"]).not.toContain(kept!.attemptId);
  });

  /** Two other tabs, one after the other: the first takes the evidence off the draft "save", the second removes the draft. */
  function removeEvidenceThenDraft(): void {
    otherTab((drafts) => drafts.map((draft) => (draft.id === "save" ? { ...draft, evidence: false, attemptId: "attempt-elsewhere" } : draft)));
    otherTab((drafts) => drafts.filter(({ id }) => id !== "save"));
  }

  function typeInEditor(bar: IterbarBarElement, text: string): void {
    click(bar, "[data-role=draft-edit]");
    type(bar, "draft-text", text);
  }

  const evidenceShown = (bar: IterbarBarElement) => all(bar, "[data-role=draft-evidence-remove]").length;
  const post = () => vi.mocked(DaemonConnection.prototype.sendFeedback);

  it.each([
    ["the save's turn comes", () => {}],
    ["the bar is told first", told],
    ["the page closes first", leavePage],
    ["the bar is removed first", (bar: IterbarBarElement) => bar.remove()],
  ])("stores a waiting edit without evidence when other tabs removed the evidence and then the draft, and %s", async (_name, settle) => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    const release = await locks.hold();
    edit(bar, "Edited here");
    expect(evidenceShown(bar)).toBe(1);
    removeEvidenceThenDraft();
    settle(bar);
    await release();
    await locks.idle();
    expect(entries()).toMatchObject([{ text: "Edited here", evidence: false }]);
    expect(["attempt-save", "attempt-elsewhere"]).not.toContain(entries()[0]!.attemptId);
    expect(evidenceShown(bar)).toBe(0);
  });

  it.each([
    ["once the edit is stored", true],
    ["while the edit still waits", false],
  ])("sends an edit without evidence %s, when other tabs removed the evidence and then the draft", async (_name, turn) => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    const release = await locks.hold();
    edit(bar, "Edited here");
    removeEvidenceThenDraft();
    if (turn) await release();
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(post()).toHaveBeenCalledTimes(1));
    expect(post().mock.calls[0]![0]).toMatchObject({ text: "Edited here", evidenceWindow: null });
    expect(post().mock.calls[0]![2]).toBeNull();
    await release();
  });

  it("sends an edit without evidence when other tabs remove the evidence and then the draft during Send all", async () => {
    seed(stored("save", { evidence: true }), stored("lead"));
    const bar = await mounted(true);
    const release = await locks.hold();
    edit(bar, "Edited here");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      click(bar, "[data-role=drafts-send]");
      await vi.advanceTimersByTimeAsync(1000);
      expect(post()).not.toHaveBeenCalled();
      removeEvidenceThenDraft();
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
    await release();
    await vi.waitFor(() => expect(post()).toHaveBeenCalled());
    expect(post().mock.calls[0]![0]).toMatchObject({ text: "Edited here", evidenceWindow: null });
    expect(post().mock.calls[0]![2]).toBeNull();
  });

  it("keeps the text of an open editor without evidence when another tab removed the draft", async () => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    typeInEditor(bar, "Typed here");
    removeEvidenceThenDraft();
    told();
    await locks.idle();
    expect(entries()).toMatchObject([{ text: "Typed here", evidence: false }]);
    expect(["attempt-save", "attempt-elsewhere"]).not.toContain(entries()[0]!.attemptId);
    expect(evidenceShown(bar)).toBe(0);
  });

  describe("a text kept as a draft of its own, before it is first stored", () => {
    const [byEditor, byEdit] = [["typed in an open editor", typeInEditor], ["saved while its store waits", edit]] as const;
    const editElsewhere = () => otherTab((drafts) =>
      drafts.map((draft) => (draft.id === "save" ? { ...draft, text: "Edited elsewhere", attemptId: "attempt-theirs" } : draft)));
    const onlyEvidence = () => otherTab((drafts) =>
      drafts.map((draft) => (draft.id === "save" ? { ...draft, evidence: false, attemptId: "attempt-elsewhere" } : draft)));

    /** A bar whose text of the draft "save" got an id of its own, as another tab edited the draft, and waits to be stored. */
    async function keptText(write: (bar: IterbarBarElement, text: string) => void) {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      const release = await locks.hold();
      write(bar, "Kept here");
      editElsewhere();
      told();
      expect(all(bar, ".draft")).toHaveLength(2);
      expect(storedTexts()).toEqual(["Edited elsewhere"]);
      return { bar, release };
    }

    const kept = () => entries().find(({ text }) => text === "Kept here");

    it.each([byEditor, byEdit].flatMap(([name, write]) => [
      [name, "its turn comes", write, removeEvidenceThenDraft, () => {}],
      [name, "the bar is told", write, removeEvidenceThenDraft, told],
      [name, "the page closes", write, removeEvidenceThenDraft, leavePage],
      [name, "the bar is removed", write, removeEvidenceThenDraft, (bar: IterbarBarElement) => bar.remove()],
      [name, "its turn comes, with the draft still stored", write, onlyEvidence, () => {}],
    ] as const))("goes without evidence that other tabs removed from the draft: %s, and %s", async (_name, _when, write, change, settle) => {
      const { bar, release } = await keptText(write);
      change();
      settle(bar);
      await release();
      await locks.idle();
      expect(kept()).toMatchObject({ evidence: false });
      expect(["attempt-save", "attempt-theirs", "attempt-elsewhere"]).not.toContain(kept()!.attemptId);
      // Its row is the last one; the draft it was a text of goes once the bar is told.
      expect(all(bar, ".draft").at(-1)!.querySelector("[data-role=draft-evidence-remove]")).toBeNull();
    });

    it.each([byEditor, byEdit])("keeps its evidence when the draft does: %s", async (_name, write) => {
      const { release } = await keptText(write);
      await release();
      expect(entries()).toMatchObject([{ text: "Edited elsewhere", evidence: true }, { text: "Kept here", evidence: true }]);
      // Stored, it is a draft like any other: what happens to the first one is not about it any more.
      removeEvidenceThenDraft();
      told();
      await locks.idle();
      expect(entries()).toMatchObject([{ text: "Kept here", evidence: true }]);
    });

    it("still goes when its edit is cancelled after the evidence went", async () => {
      const { bar, release } = await keptText(typeInEditor);
      onlyEvidence();
      told();
      click(bar, "[data-role=draft-cancel]");
      await release();
      expect(texts(bar)).toEqual(["Edited elsewhere"]);
      expect(entries()).toMatchObject([{ text: "Edited elsewhere", evidence: false }]);
    });

    it("goes without evidence when there was no room for it as the page closed", async () => {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      const release = await locks.hold();
      edit(bar, "Kept here");
      editElsewhere();
      const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Fake full storage", "QuotaExceededError");
      });
      leavePage();
      full.mockRestore();
      expect(storedTexts()).toEqual(["Edited elsewhere"]);
      removeEvidenceThenDraft();
      leavePage();
      expect(kept()).toMatchObject({ evidence: false });
      await release();
    });

    it.each([
      ["before the check", false],
      ["between two reads right before the post", true],
    ])("is sent without evidence that other tabs removed from the draft %s", async (_name, between) => {
      const { bar, release } = await keptText(edit);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        // Only the kept text is left to send.
        click(bar, "[data-role=drafts-send]");
        await vi.advanceTimersByTimeAsync(1000);
        expect(post()).not.toHaveBeenCalled();
        if (between) duringNextRead(removeEvidenceThenDraft);
        else removeEvidenceThenDraft();
        await vi.advanceTimersByTimeAsync(10_000);
      } finally {
        vi.useRealTimers();
      }
      await release();
      await vi.waitFor(() => expect(posts).toContain("Kept here"));
      const [draft, , file] = post().mock.calls.find(([{ text }]) => text === "Kept here")!;
      expect(draft).toMatchObject({ evidenceWindow: null });
      expect(file).toBeNull();
    });
  });

  /** Runs `change`, by other tabs, right after the next read of the storage. */
  function duringNextRead(change: () => void): void {
    const get = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(function (this: Storage, key) {
      const before = get.call(this, key);
      change();
      return before;
    });
  }

  it("keeps evidence off an edit that gets an id of its own as the page closes, when the project it is leaving lost the draft", async () => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Fake full storage", "QuotaExceededError");
    });
    bar.project = "/fake/other";
    edit(bar, "Edited here");
    await locks.idle();
    full.mockRestore();
    removeEvidenceThenDraft();
    const other = new DraftStore("/fake/other");
    other.save([stored("save", { evidence: true, text: "Edited elsewhere" })]);
    leavePage();
    expect(new DraftStore("/fake/other").load(9)).toMatchObject([{ text: "Edited elsewhere" }, { text: "Edited here", evidence: false }]);
  });

  it("keeps the evidence of an edit whose draft is only too old to be read back", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
      edit(bar, "Edited here");
      await locks.idle();
      expect(entries()).toMatchObject([{ text: "Edited here", evidence: true }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stores a waiting edit without evidence when other tabs removed it just before seven days and its turn comes just after", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      const release = await locks.hold();
      edit(bar, "Edited here");
      vi.setSystemTime(Date.now() + MAX_DRAFT_AGE_MS - 1000);
      removeEvidenceThenDraft();
      vi.setSystemTime(Date.now() + 2000);
      await release();
      expect(entries()).toMatchObject([{ text: "Edited here", evidence: false }]);
      expect(["attempt-save", "attempt-elsewhere"]).not.toContain(entries()[0]!.attemptId);
      expect(evidenceShown(bar)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops evidence from an edit whose aged stored entry already has evidence off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      const release = await locks.hold();
      edit(bar, "Edited here");
      otherTab(([draft]) => [{ ...draft!, evidence: false, attemptId: "attempt-elsewhere" }]);
      vi.setSystemTime(Date.now() + MAX_DRAFT_AGE_MS + 1000);
      await release();
      expect(entries()).toMatchObject([{ text: "Edited here", evidence: false }]);
      expect(["attempt-save", "attempt-elsewhere"]).not.toContain(entries()[0]!.attemptId);
      expect(evidenceShown(bar)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the evidence of a draft that is too old after this tab's own saves", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      vi.setSystemTime(Date.now() + MAX_DRAFT_AGE_MS + 1000);
      add(bar, "lead", "Added here");
      await locks.idle();
      told();
      await locks.idle();
      expect(evidenceShown(bar)).toBe(2);
      edit(bar, "Edited here");
      await locks.idle();
      // The edit starts its seven days again.
      expect(new DraftStore(PROJECT).load(9)).toMatchObject([{ text: "Added here" }, { text: "Edited here", evidence: true }]);
      const edited = attemptWithoutEvidence(entries().find(({ id }) => id === "save")!.attemptId);
      click(bar, "[data-role=draft-remove]");
      await locks.idle();
      expect(drafts().map((entry) => entry.text)).toEqual(["Added here"]);
      // The edited revision, and the one the edit replaced.
      expect(entries().filter(isMark)).toEqual([edited, "attempt-sav"].map((revision) => ({ id: "save", goneAt: Date.now(), revision })));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a draft that is only too old, without evidence once it is no longer stored", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      vi.setSystemTime(Date.now() + MAX_DRAFT_AGE_MS - 1000);
      removeEvidenceThenDraft();
      vi.setSystemTime(Date.now() + 2000);
      told();
      await locks.idle();
      expect(texts(bar)).toEqual(["Fake text of save"]);
      expect(evidenceShown(bar)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["an edit whose draft is removed too", ["Edited here"], removeEvidenceThenDraft, /^attempt-(?!save$|elsewhere$)/],
    ["a draft edited back to its stored text", ["Edited here", "Fake text of save"], () =>
      otherTab((drafts) => drafts.map((draft) => (draft.id === "save" ? { ...draft, evidence: false, attemptId: "attempt-elsewhere" } : draft))),
    // The other tab's draft as it is now: the same text, without evidence.
    /^attempt-elsewhere$/],
  ])("sends %s without evidence when another tab removes it between two reads right before the post", async (_name, edits, change, attempt) => {
    seed(stored("save", { evidence: true }), stored("lead"));
    const bar = await mounted(true);
    const release = await locks.hold();
    for (const text of edits) edit(bar, text);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      click(bar, "[data-role=drafts-send]");
      await vi.advanceTimersByTimeAsync(1000);
      expect(post()).not.toHaveBeenCalled();
      const get = Storage.prototype.getItem;
      const read = vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(function (this: Storage, key) {
        const before = get.call(this, key);
        change();
        return before;
      });
      await vi.advanceTimersByTimeAsync(10_000);
      read.mockRestore();
    } finally {
      vi.useRealTimers();
    }
    await release();
    await vi.waitFor(() => expect(post()).toHaveBeenCalled());
    const [draft, , file] = post().mock.calls[0]!;
    expect(draft).toMatchObject({ text: edits.at(-1), evidenceWindow: null });
    expect(draft.attemptId).toMatch(attempt);
    expect(file).toBeNull();
  });

  describe("Send all of a draft with evidence, when another tab holds the lock as the evidence is ready", () => {
    const evidenceOff = () => otherTab((drafts) => drafts.map((draft) => ({ ...draft, evidence: false, attemptId: "attempt-elsewhere" })));

    /** A bar whose Send all has its evidence, and waits for the lock another tab holds. */
    async function sending(whenHeld = () => {}) {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      const release = await locks.hold();
      whenHeld();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        click(bar, "[data-role=drafts-send]");
        await vi.advanceTimersByTimeAsync(10_000);
      } finally {
        vi.useRealTimers();
      }
      return { bar, release };
    }

    it.each([
      ["was waiting for its turn first", false],
      ["asked for its turn while Send all waited", true],
    ])("goes without evidence when the removal in another tab %s", async (_name, late) => {
      const remove = () => void locks.request(DRAFTS_STORAGE_KEY, evidenceOff);
      const { release } = await sending(late ? () => {} : remove);
      if (late) remove();
      await release();
      await vi.waitFor(() => expect(post()).toHaveBeenCalledTimes(1));
      expect(post().mock.calls[0]![0]).toMatchObject({ evidenceWindow: null, attemptId: "attempt-elsewhere" });
      expect(post().mock.calls[0]![2]).toBeNull();
    });

    it("goes with its evidence once the lock is free and nothing was removed", async () => {
      const { bar, release } = await sending();
      expect(post()).not.toHaveBeenCalled();
      await release();
      await vi.waitFor(() => expect(bar.draftCount).toBe(0));
      expect(post().mock.calls[0]![0].evidenceWindow).not.toBeNull();
      expect(post().mock.calls[0]![2]).not.toBeNull();
    });

    it("is posted while it has the lock, and does not keep it until the answer", async () => {
      const { release } = await sending();
      let held: boolean | null = null;
      post().mockImplementationOnce(() => {
        held = locks.held;
        return new Promise(() => {});
      });
      await release();
      await vi.waitFor(() => expect(post()).toHaveBeenCalledTimes(1));
      expect(held).toBe(true);
      await locks.idle();
      expect(post().mock.calls[0]![2]).not.toBeNull();
    });

    it("stays in the tray with the reason when the daemon refuses it", async () => {
      const { bar, release } = await sending();
      post().mockImplementationOnce(() => Promise.reject(new Error("Fake refusal")));
      await release();
      await vi.waitFor(() => expect(all(bar, ".draft .composer-error").map(({ textContent }) => textContent)).toEqual(["Fake refusal"]));
      expect(entries()).toMatchObject([{ id: "save", evidence: true }]);
    });

    it.each([
      ["the page closes", leavePage],
      ["the bar is removed", (bar: IterbarBarElement) => bar.remove()],
    ])("is not posted unchecked when %s while it waits, and stays stored", async (_name, close) => {
      const { bar, release } = await sending();
      close(bar);
      await Promise.resolve();
      expect(post()).not.toHaveBeenCalled();
      expect(entries()).toMatchObject([{ id: "save", evidence: true }]);
      evidenceOff();
      await release();
      await vi.waitFor(() => expect(bar.draftCount).toBe(0));
      expect(post().mock.calls[0]![2]).toBeNull();
    });

    it("goes with its evidence at once when the browser refuses the lock", async () => {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      useLocks({ request: () => Promise.reject(new DOMException("Fake refusal", "SecurityError")) });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        click(bar, "[data-role=drafts-send]");
        await vi.advanceTimersByTimeAsync(10_000);
      } finally {
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(bar.draftCount).toBe(0));
      expect(post().mock.calls[0]![2]).not.toBeNull();
    });

    it.each([
      ["moves it to another project", () => {
        const [from, to] = [new DraftStore(PROJECT), new DraftStore("/fake/other")];
        const [draft] = from.load(100);
        to.save([{ ...draft!, evidence: false, attemptId: "attempt-elsewhere" }]);
        from.save([]);
      }],
      ["removes it without moving it", () => {
        evidenceOff();
        otherTab(() => []);
      }],
    ])("is not sent when the bar changes project during Send all after another tab turns evidence off and %s", async (_name, elsewhere) => {
      const { bar, release } = await sending();
      elsewhere();
      bar.project = "/fake/third";
      await release();
      await vi.waitFor(() => expect(bar.draftCount).toBe(0));
      await locks.idle();
      expect(post()).not.toHaveBeenCalled();
      expect(new DraftStore("/fake/third").load(9)).toEqual([]);
    });

    it("is left to the other project, with its evidence, when another tab moved it there and this bar moves elsewhere during Send all", async () => {
      const { bar, release } = await sending();
      const [from, to] = [new DraftStore(PROJECT), new DraftStore("/fake/other")];
      to.save(from.load(100));
      from.save([]);
      bar.project = "/fake/third";
      await release();
      await vi.waitFor(() => expect(bar.draftCount).toBe(0));
      await locks.idle();
      expect(post()).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem(draftsStorageKey("/fake/other")) ?? "[]")).toMatchObject([{ id: "save", evidence: true, attemptId: "attempt-save" }]);
    });

    it("counts a draft another tab sent once less in the batch when the bar changes project during Send all", async () => {
      seed(stored("save"), stored("lead"), stored("gone"));
      const bar = await mounted();
      const sizes = vi.spyOn(DaemonConnection.prototype, "setBatchSize").mockResolvedValue(undefined as never);
      let answer = () => {};
      const send = post().getMockImplementation()!;
      post().mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => (answer = resolve));
        return send(...args);
      });
      click(bar, "[data-role=drafts-send]");
      await vi.waitFor(() => expect(post()).toHaveBeenCalledTimes(1));
      otherTab((drafts) => drafts.filter(({ id }) => id !== "gone"));
      told();
      bar.project = "/fake/third";
      await locks.idle();
      answer();
      await vi.waitFor(() => expect(bar.draftCount).toBe(0));
      expect(post().mock.calls.map(([{ text, batchSize }]) => [text, batchSize])).toEqual([["Fake text of save", 3], ["Fake text of lead", 3]]);
      await vi.waitFor(() => expect(sizes).toHaveBeenCalled());
      expect(sizes.mock.calls.map(([, size]) => size)).toEqual([2]);
    });

    it("keeps evidence when this bar moves during Send all to the project that still holds the draft with evidence", async () => {
      const { bar, release } = await sending();
      const [from, to] = [new DraftStore(PROJECT), new DraftStore("/fake/other")];
      to.save(from.load(100));
      from.save([]);
      bar.project = "/fake/other";
      await release();
      await vi.waitFor(() => expect(bar.draftCount).toBe(0));
      expect(post().mock.calls[0]![0].evidenceWindow).not.toBeNull();
      expect(post().mock.calls[0]![2]).not.toBeNull();
    });
  });

  describe("evidence turned off here on a draft that then leaves the tray, all in one turn", () => {
    const editElsewhere = () => otherTab(([draft]) => [{ ...draft!, text: "Edited elsewhere", attemptId: "attempt-elsewhere" }]);
    const removeEvidence = (bar: IterbarBarElement) => click(bar, "[data-role=draft-evidence-remove]");
    const removeDraft = (bar: IterbarBarElement) => click(bar, "[data-role=draft-remove]");

    function expectOff(list: StoredDraft[], text: string): void {
      expect(list).toMatchObject([{ text, evidence: false }]);
      expect(["attempt-save", "attempt-elsewhere"]).not.toContain(list[0]!.attemptId);
    }

    it.each([
      ["on the draft", "its turn comes", removeEvidence, () => {}],
      ["on the draft", "the page closes", removeEvidence, leavePage],
      ["on the bar", "its turn comes", (bar: IterbarBarElement) => void (bar.evidence = false), () => {}],
    ])("stays off the text another tab stored: %s, when %s", async (_where, _when, turnOff, settle) => {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      const release = await locks.hold();
      editElsewhere();
      turnOff(bar);
      removeDraft(bar);
      settle();
      await release();
      expect(bar.draftCount).toBe(0);
      expectOff(drafts(), "Edited elsewhere");
      expect(marked()).toEqual(["save"]);
    });

    it("stays off once there is room to store it", async () => {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      const release = await locks.hold();
      editElsewhere();
      removeEvidence(bar);
      removeDraft(bar);
      const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Fake full storage", "QuotaExceededError");
      });
      await release();
      full.mockRestore();
      expect(entries()).toMatchObject([{ evidence: true }]);
      leavePage();
      expectOff(drafts(), "Edited elsewhere");
      expect(marked()).toEqual(["save"]);
    });

    it("stays off in the project the bar is leaving", async () => {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      const release = await locks.hold();
      editElsewhere();
      removeEvidence(bar);
      bar.project = "/fake/other";
      removeDraft(bar);
      await release();
      expectOff(drafts(), "Edited elsewhere");
      expect(marked()).toEqual(["save"]);
    });

    it("stays off another text in the project the bar moves to", async () => {
      seed(stored("save", { evidence: true }));
      new DraftStore("/fake/other").save([stored("save", { evidence: true, text: "Edited in the other project", attemptId: "attempt-elsewhere" })]);
      const bar = await mounted(true);
      const release = await locks.hold();
      bar.project = "/fake/other";
      removeEvidence(bar);
      removeDraft(bar);
      await release();
      expect(texts(bar)).toEqual(["Edited in the other project"]);
      expect(evidenceShown(bar)).toBe(0);
      expectOff(new DraftStore("/fake/other").load(9), "Edited in the other project");
    });
  });

  describe("evidence turned off here on a draft that another tab moves to another project first", () => {
    const OTHER = "/fake/other";
    const listOf = (project: string | null) => JSON.parse(localStorage.getItem(draftsStorageKey(project)) ?? "[]") as StoredDraft[];
    const removeEvidence = (bar: IterbarBarElement) => click(bar, "[data-role=draft-evidence-remove]");
    const removeDraft = (bar: IterbarBarElement) => click(bar, "[data-role=draft-remove]");

    /** Another tab's bar changes from the project `from` to `to`, and takes its tray along. */
    function moveElsewhere(from: string | null = PROJECT, to: string | null = OTHER): void {
      const [left, joined] = [new DraftStore(from), new DraftStore(to)];
      const tray = left.load(100);
      joined.save([...joined.load(100), ...tray]);
      left.save([]);
    }

    /** The draft "save" is without evidence in the list of `project`, as a new attempt, and the draft next to it is as it was. */
    function expectOff(project: string | null = OTHER, left: string[] = []): void {
      expect(drafts()).toEqual([]);
      expect(marked()).toEqual(left);
      expect(listOf(project)).toMatchObject([
        { id: "other", evidence: true, attemptId: "attempt-other" }, { id: "save", text: "Fake text of save", evidence: false },
      ]);
      expect(listOf(project)[1]!.attemptId).not.toBe("attempt-save");
    }

    const seedBoth = (project: string | null = OTHER) => {
      seed(stored("save", { evidence: true }));
      new DraftStore(project).save([stored("other", { evidence: true })]);
    };

    it.each([
      ["on the draft", removeEvidence],
      ["on the draft, which is then removed", (bar: IterbarBarElement) => {
        removeEvidence(bar);
        removeDraft(bar);
      }],
      ["on the bar", (bar: IterbarBarElement) => void (bar.evidence = false)],
      ["on the bar, before the bar is told that the draft is gone", (bar: IterbarBarElement) => {
        inDraftsTurn(told);
        bar.evidence = false;
      }],
    ])("goes off in that project too: %s", async (where, turnOff) => {
      seedBoth();
      const bar = await mounted(true);
      const release = await locks.hold();
      inDraftsTurn(moveElsewhere);
      turnOff(bar);
      await release();
      await locks.idle();
      if (where.endsWith("removed")) {
        expect(drafts()).toEqual([]);
        expect(marked()).toEqual(["save"]);
        expect(listOf(OTHER).filter((entry) => !isMark(entry))).toMatchObject([
          { id: "other", evidence: true, attemptId: "attempt-other" },
        ]);
        expect(listOf(OTHER).filter(isMark).map(({ id }) => id)).toEqual(["save"]);
      } else expectOff();
    });

    it.each([["a project after several moves", "/fake/third"], ["no project", null]])("goes off in %s", async (_name, last) => {
      seedBoth(last);
      const bar = await mounted(true);
      const release = await locks.hold();
      inDraftsTurn(() => {
        moveElsewhere();
        moveElsewhere(OTHER, last);
      });
      removeEvidence(bar);
      await release();
      expectOff(last);
    });

    it("goes off there when the page closes first", async () => {
      seedBoth();
      const bar = await mounted(true);
      const release = await locks.hold();
      moveElsewhere();
      removeEvidence(bar);
      leavePage();
      expectOff();
      await release();
      expectOff();
    });

    it("goes off there in the room that drafts too old to be restored take up", async () => {
      seedBoth();
      const bar = await mounted(true);
      const release = await locks.hold();
      moveElsewhere();
      const key = draftsStorageKey(OTHER);
      const aged = { ...stored("aged"), createdAt: Date.now() - MAX_DRAFT_AGE_MS - 1000 };
      localStorage.setItem(key, JSON.stringify([aged, ...listOf(OTHER)]));
      const set = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name, value) {
        if (name === key && value.includes('"aged"')) throw new DOMException("Fake full storage", "QuotaExceededError");
        set.call(this, name, value);
      });
      removeEvidence(bar);
      await release();
      expectOff();
    });

    it("goes off a moved draft that is too old to be restored", async () => {
      seedBoth();
      const bar = await mounted(true);
      const release = await locks.hold();
      moveElsewhere();
      const createdAt = Date.now() - MAX_DRAFT_AGE_MS - 1000;
      localStorage.setItem(draftsStorageKey(OTHER), JSON.stringify(listOf(OTHER).map((entry) => ({ ...entry, createdAt }))));
      removeEvidence(bar);
      await release();
      expectOff();
    });

    it("does not write a list that holds no such draft with evidence", async () => {
      seed(stored("save", { evidence: true }));
      const untouched = JSON.stringify([{ note: "Fake entry this version cannot read" }, { ...stored("other", { evidence: true }), createdAt: Date.now() }]);
      localStorage.setItem(draftsStorageKey(OTHER), untouched);
      const bar = await mounted(true);
      removeEvidence(bar);
      await locks.idle();
      expect(entries()).toMatchObject([{ evidence: false }]);
      expect(localStorage.getItem(draftsStorageKey(OTHER))).toBe(untouched);
    });

    it("goes off in a destination list that is already at the storage length limit", async () => {
      const attempt = localId("attempt");
      seed(stored("save", { evidence: true, attemptId: attempt }));
      const bar = await mounted(true);
      const said = () => all(bar, "[data-role=announce]")[0]!.textContent;
      const release = await locks.hold();
      inDraftsTurn(() => {
        moveElsewhere();
        const key = draftsStorageKey(OTHER);
        const [moved] = listOf(OTHER);
        const filler = { ...stored("other", { evidence: true }), createdAt: Date.now() };
        const base = JSON.stringify([filler, moved]);
        const pad = MAX_STORED_DRAFTS_LENGTH - base.length;
        const full = JSON.stringify([{ ...filler, pageUrl: `${filler.pageUrl}${"a".repeat(pad)}` }, moved]);
        expect(full.length).toBe(MAX_STORED_DRAFTS_LENGTH);
        localStorage.setItem(key, full);
      });
      removeEvidence(bar);
      await release();
      await locks.idle();
      expect(entries()).toEqual([]);
      expect(listOf(OTHER)).toMatchObject([
        { id: "other", evidence: true },
        { id: "save", text: "Fake text of save", evidence: false },
      ]);
      expect(listOf(OTHER)[1]!.attemptId).toMatch(/^attempt-/);
      expect(listOf(OTHER)[1]!.attemptId).not.toBe(attempt);
      await vi.waitFor(() => expect(said()).toContain("Evidence removed"));
    });

    it("does not announce removal when the destination list still refuses the write", async () => {
      seedBoth();
      const bar = await mounted(true);
      const said = () => all(bar, "[data-role=announce]")[0]!.textContent;
      const release = await locks.hold();
      moveElsewhere();
      const set = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name, value) {
        if (name === draftsStorageKey(OTHER)) throw new DOMException("Fake full storage", "QuotaExceededError");
        set.call(this, name, value);
      });
      removeEvidence(bar);
      await release();
      await locks.idle();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(listOf(OTHER)).toMatchObject([{ id: "other", evidence: true }, { id: "save", evidence: true }]);
      expect(said()).not.toContain("Evidence removed");
      expect(evidenceShown(bar)).toBe(1);
    });
  });

  it.each([
    ["at the first restore", null],
    ["at a change of project", "/fake/other"],
  ])("restores a draft without evidence when it was turned off and on again while the restore waits %s", async (_name, from) => {
    seed(stored("save", { evidence: true }));
    let release = await locks.hold();
    const bar = mountIterbarBar({ project: from ?? PROJECT, evidence: true, daemonUrl: "http://127.0.0.1:4555", token: "0".repeat(64) });
    if (from) {
      await release();
      release = await locks.hold();
      bar.project = PROJECT;
    }
    bar.evidence = false;
    bar.evidence = true;
    await release();
    expect(texts(bar)).toEqual(["Fake text of save"]);
    expect(evidenceShown(bar)).toBe(0);
    expect(entries()).toMatchObject([{ evidence: false }]);
    expect(entries()[0]!.attemptId).not.toBe("attempt-save");
  });

  it("restores a draft without evidence when it was off as the restore was asked for, and on at its turn", async () => {
    seed(stored("save", { evidence: true }));
    const release = await locks.hold();
    const bar = mount();
    bar.evidence = true;
    await release();
    expect(evidenceShown(bar)).toBe(0);
    expect(entries()).toMatchObject([{ evidence: false }]);
  });

  it.each([
    ["a save here comes before the bar is told", true],
    ["the bar is told first", false],
  ])("does not drop a kept draft on Cancel once another tab removed its evidence, when %s", async (_name, saveFirst) => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    typeInEditor(bar, "Typed here");
    otherTab(([draft]) => [{ ...draft!, text: "Edited elsewhere", attemptId: "attempt-elsewhere" }]);
    told();
    await locks.idle();
    expect(entries()).toMatchObject([{ text: "Edited elsewhere" }, { text: "Typed here", evidence: true }]);
    otherTab(([theirs, kept]) => [theirs!, { ...kept!, evidence: false, attemptId: "attempt-kept" }]);
    if (saveFirst) {
      add(bar, "lead", "Added here");
      await locks.idle();
    }
    told();
    await locks.idle();
    click(bar, "[data-role=draft-cancel]");
    await locks.idle();
    expect(storedTexts()).toEqual(["Edited elsewhere", "Typed here", ...(saveFirst ? ["Added here"] : [])]);
    expect(entries()[1]).toMatchObject({ evidence: false, attemptId: "attempt-kept" });
  });

  /** Every write is refused, until what this returns is called. */
  function refuseWrites(): () => void {
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Fake full storage", "QuotaExceededError");
    });
    return () => full.mockRestore();
  }

  const errors = (bar: IterbarBarElement) => all(bar, ".draft .composer-error").map((line) => line.textContent);
  const evidenceLines = (bar: IterbarBarElement) => all(bar, "[data-role=draft-evidence]").map((line) => line.textContent);
  const stuck = [expect.stringMatching(/^Evidence not removed everywhere: .* Press Remove evidence to try again\.$/)];

  it("says so when evidence turned off while the restore waits stays stored, and removes it at a second click", async () => {
    seed(stored("save", { evidence: true }));
    const release = await locks.hold();
    const bar = mount(true);
    bar.evidence = false;
    const room = refuseWrites();
    await release();
    expect(errors(bar)).toEqual(stuck);
    expect(evidenceShown(bar)).toBe(1);
    // What this tab sends.
    expect(evidenceLines(bar)).toEqual(["No evidence attached"]);
    expect(entries()).toMatchObject([{ evidence: true }]);
    room();
    click(bar, "[data-role=draft-evidence-remove]");
    await locks.idle();
    expect(entries()).toMatchObject([{ id: "save", evidence: false, attemptId: attemptWithoutEvidence("attempt-save") }]);
    expect(errors(bar)).toEqual([]);
    expect(evidenceShown(bar)).toBe(0);
  });

  it("says that evidence is not removed rather than why the draft was not sent", async () => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    post().mockImplementationOnce(() => Promise.reject(new Error("Fake refusal")));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      click(bar, "[data-role=drafts-send]");
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(errors(bar)).toEqual(["Fake refusal"]));
    const room = refuseWrites();
    click(bar, "[data-role=draft-evidence-remove]");
    await locks.idle();
    expect(errors(bar)).toEqual(stuck);
    room();
    click(bar, "[data-role=draft-evidence-remove]");
    await locks.idle();
    expect(errors(bar)).toEqual(["Fake refusal"]);
  });

  it("does not start the seven days of a draft again when its evidence is removed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      vi.setSystemTime(Date.now() + MAX_DRAFT_AGE_MS + 1000);
      click(bar, "[data-role=draft-evidence-remove]");
      await locks.idle();
      expect(entries()).toMatchObject([{ id: "save", evidence: false }]);
      expect(texts(bar)).toEqual(["Fake text of save"]);
      bar.remove();
      await locks.idle();
      expect(texts(await mounted(true))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends a draft that another tab's save dropped as too old, without evidence and as a new attempt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      vi.setSystemTime(Date.now() + MAX_DRAFT_AGE_MS + 1000);
      otherTab((stillStored) => [...stillStored, stored("lead")]);
      expect(entries()).toMatchObject([{ id: "lead" }]);
      click(bar, "[data-role=drafts-send]");
      await vi.waitFor(() => expect(bar.draftCount).toBe(0));
      expect(post().mock.calls.map(([draft, , file]) => [draft.text, draft.attemptId, file])).toEqual([
        ["Fake text of save", attemptWithoutEvidence("attempt-save"), null],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says that a draft's evidence is removed once that is stored", async () => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    const said = () => all(bar, "[data-role=announce]")[0]!.textContent;
    const release = await locks.hold();
    click(bar, "[data-role=draft-evidence-remove]");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(evidenceShown(bar)).toBe(1);
    expect(said()).not.toContain("Evidence removed");
    await release();
    await locks.idle();
    expect(entries()).toMatchObject([{ evidence: false }]);
    expect(evidenceShown(bar)).toBe(0);
    await vi.waitFor(() => expect(said()).toContain("Evidence removed"));
  });

  describe("Cancel of the edit a stored text was kept for, while the lock is held", () => {
    /** A bar with an open editor on the stored text "Typed here", which was kept as another tab edited its draft. */
    async function keptAndStored(): Promise<IterbarBarElement> {
      seed(stored("save", { evidence: true }));
      const bar = await mounted(true);
      typeInEditor(bar, "Typed here");
      otherTab(([draft]) => [{ ...draft!, text: "Edited elsewhere", attemptId: "attempt-theirs" }]);
      told();
      await locks.idle();
      expect(storedTexts()).toEqual(["Edited elsewhere", "Typed here"]);
      return bar;
    }

    const evidenceOffKept = () => otherTab(([theirs, kept]) => [theirs!, { ...kept!, evidence: false, attemptId: "attempt-kept" }]);
    const cancel = (bar: IterbarBarElement) => click(bar, "[data-role=draft-cancel]");
    const removeKept = (bar: IterbarBarElement) => all(bar, "[data-role=draft-remove]").at(-1)!.click();

    it.each([
      ["its turn comes", () => {}],
      ["the page closes", leavePage],
      ["the bar is removed", (bar: IterbarBarElement) => bar.remove()],
    ])("leaves it stored as another tab changed it before %s", async (_name, settle) => {
      const bar = await keptAndStored();
      const release = await locks.hold();
      cancel(bar);
      evidenceOffKept();
      settle(bar);
      await release();
      await locks.idle();
      expect(entries()).toMatchObject([{ text: "Edited elsewhere" }, { text: "Typed here", evidence: false, attemptId: "attempt-kept" }]);
    });

    it.each([true, false])("keeps the moved draft after another tab cancels, removing evidence: %s", async (removeEvidence) => {
      const a = await keptAndStored();
      const destination = "/fake/cancel-destination";
      const open = (project: string) => {
        const bar = document.createElement("iterbar-bar");
        Object.assign(bar, { project, evidence: true, daemonUrl: "http://127.0.0.1:4555", token: "0".repeat(64) });
        document.body.append(bar);
        return bar;
      };
      const b = open(PROJECT);
      await locks.idle();
      expect(texts(b)).toContain("Typed here");
      if (removeEvidence) all(b, "[data-role=draft-evidence-remove]").at(-1)!.click();
      b.project = destination;
      await locks.idle();
      expect(new DraftStore(destination).load(100).find(({ text }) => text === "Typed here")?.evidence).toBe(!removeEvidence);
      cancel(a);
      await locks.idle();
      told();
      await locks.idle();
      expect(texts(b)).toContain("Typed here");
      b.remove();
      const reloaded = open(destination);
      await locks.idle();
      expect(texts(reloaded)).toContain("Typed here");
    });

    it("shows it as another tab changed it when the bar changes project and back meanwhile", async () => {
      const bar = await keptAndStored();
      const release = await locks.hold();
      bar.project = "/fake/other";
      bar.project = PROJECT;
      cancel(bar);
      evidenceOffKept();
      await release();
      await locks.idle();
      expect(entries().find(({ text }) => text === "Typed here")).toMatchObject({ evidence: false, attemptId: "attempt-kept" });
    });

    it("drops it when no other tab changed it", async () => {
      const bar = await keptAndStored();
      const release = await locks.hold();
      cancel(bar);
      await release();
      expect(drafts().map((entry) => entry.text)).toEqual(["Edited elsewhere"]);
      expect(marked()).toEqual([]);
    });

    it("drops it when the evidence was turned off here first", async () => {
      const bar = await keptAndStored();
      const release = await locks.hold();
      bar.evidence = false;
      cancel(bar);
      await release();
      expect(drafts().map(({ text }) => text)).toEqual(["Edited elsewhere"]);
      expect(marked()).toEqual([]);
      bar.remove();
      await locks.idle();
      expect(texts(await mounted())).toEqual(["Edited elsewhere"]);
    });

    it("leaves it stored when another tab had turned its evidence off before this one did", async () => {
      const bar = await keptAndStored();
      const release = await locks.hold();
      otherTab(([theirs, kept]) => [theirs!, { ...kept!, evidence: false, attemptId: attemptWithoutEvidence(kept!.attemptId) }]);
      bar.evidence = false;
      cancel(bar);
      await release();
      expect(storedTexts()).toEqual(["Edited elsewhere", "Typed here"]);
    });

    it("does not come back when storage refused to drop it, after a change of project and back", async () => {
      const bar = await keptAndStored();
      const room = refuseWrites();
      cancel(bar);
      await locks.idle();
      bar.project = "/fake/other";
      await locks.idle();
      bar.project = PROJECT;
      await locks.idle();
      expect(storedTexts()).toEqual(["Edited elsewhere", "Typed here"]);
      expect(texts(bar)).toEqual(["Edited elsewhere"]);
      room();
      leavePage();
      expect(texts(bar)).toEqual(["Edited elsewhere"]);
      expect(drafts().map(({ text }) => text)).toEqual(["Edited elsewhere"]);
      expect(marked()).toEqual([]);
    });

    it("is not Remove, which drops it with its evidence removed elsewhere too", async () => {
      const bar = await keptAndStored();
      // Saved, so its row has Remove again.
      click(bar, "[data-role=draft-save]");
      await locks.idle();
      const { id: kept } = entries()[1]!;
      const release = await locks.hold();
      removeKept(bar);
      evidenceOffKept();
      await release();
      expect(drafts().map((entry) => entry.text)).toEqual(["Edited elsewhere"]);
      expect(marked()).toEqual([kept]);
    });
  });

  it("does not drop a stored text of an open editor on Cancel once another tab removed its evidence, when its first save met a conflict", async () => {
    seed(stored("save", { evidence: true }), stored("lead"));
    const bar = await mounted(true);
    const release = await locks.hold();
    all(bar, "[data-role=draft-edit]")[1]!.click();
    (all(bar, "[data-role=draft-text]")[0] as HTMLTextAreaElement).value = "Lead edited here";
    click(bar, "[data-role=draft-save]");
    typeInEditor(bar, "Typed here");
    otherTab(([save, lead]) => [{ ...save!, text: "Edited elsewhere", attemptId: "attempt-theirs" }, lead!]);
    told();
    // Not told of this one before the waiting save has its turn.
    otherTab(([save, lead]) => [save!, { ...lead!, text: "Lead edited elsewhere", attemptId: "attempt-lead" }]);
    await release();
    expect(storedTexts()).toEqual(["Edited elsewhere", "Lead edited elsewhere", "Typed here"]);
    otherTab((drafts) => drafts.map((draft) => (draft.text === "Typed here" ? { ...draft, evidence: false, attemptId: "attempt-kept" } : draft)));
    told();
    await locks.idle();
    click(bar, "[data-role=draft-cancel]");
    await locks.idle();
    expect(entries().find(({ text }) => text === "Typed here")).toMatchObject({ evidence: false, attemptId: "attempt-kept" });
    expect(texts(bar)).toContain("Typed here");
  });

  it("stores a new draft in the room that drafts too old to be restored take up", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      seed(stored("save"));
      const bar = await mounted();
      vi.setSystemTime(Date.now() + MAX_DRAFT_AGE_MS + 1000);
      const set = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
        if (key === KEY && (JSON.parse(value) as unknown[]).length > 1) throw new DOMException("Fake full storage", "QuotaExceededError");
        set.call(this, key, value);
      });
      add(bar, "lead", "Added here");
      await locks.idle();
      expect(storedTexts()).toEqual(["Added here"]);
      // The old one is still here to send.
      told();
      await locks.idle();
      expect(texts(bar)).toEqual(["Fake text of save", "Added here"]);
      expect(storedTexts()).toEqual(["Added here"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on an edit there is no room for once the bar is removed", async () => {
    seed(stored("save"));
    const bar = await mounted();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Fake full storage", "QuotaExceededError");
    });
    edit(bar, "Edited here");
    bar.remove();
    leavePage();
    await locks.idle();
    expect(storedTexts()).toEqual(["Fake text of save"]);
  });

  it("does not store the tray again when the page closes after its storage was cleared", async () => {
    const bar = await mounted();
    add(bar, "save", "Stored before");
    await locks.idle();
    expect(storedTexts()).toEqual(["Stored before"]);
    localStorage.removeItem(KEY);
    leavePage();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("stops listening for the page to close once a removed bar has stored its tray", async () => {
    const bar = await mounted();
    const release = await locks.hold();
    add(bar, "save", "Added before the bar went");
    const remove = vi.spyOn(window, "removeEventListener");
    const stopped = () => remove.mock.calls.filter(([type]) => type === "pagehide").length;
    bar.remove();
    expect(stopped()).toBe(0);
    await release();
    expect(storedTexts()).toEqual(["Added before the bar went"]);
    expect(stopped()).toBe(1);
  });

  it("stores evidence turned off on a removed bar when the page closes, and stops listening afterwards", async () => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    bar.remove();
    await locks.idle();
    const release = await locks.hold();
    try {
      const remove = vi.spyOn(window, "removeEventListener");
      const stopped = () => remove.mock.calls.filter(([type]) => type === "pagehide").length;
      bar.evidence = false;
      expect(entries()).toMatchObject([{ id: "save", evidence: true }]);
      expect(stopped()).toBe(0);
      leavePage();
      expect(entries()).toMatchObject([{ id: "save", evidence: false }]);
      expect(entries()[0]!.attemptId).not.toBe("attempt-save");
      expect(stopped()).toBe(1);
    } finally {
      await release();
    }
    expect(entries()).toMatchObject([{ id: "save", evidence: false }]);
  });

  it("forgets a draft whose Send all answers after the bar was removed when the page closes, and stops listening afterwards", async () => {
    seed(stored("save"));
    const bar = await mounted();
    let answer = () => {};
    const send = post().getMockImplementation()!;
    post().mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return send(...args);
    });
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(post()).toHaveBeenCalledTimes(1));
    bar.remove();
    await locks.idle();
    const release = await locks.hold();
    try {
      const remove = vi.spyOn(window, "removeEventListener");
      const stopped = () => remove.mock.calls.filter(([type]) => type === "pagehide").length;
      answer();
      await vi.waitFor(() => expect(bar.draftCount).toBe(0));
      expect(entries()).toMatchObject([{ id: "save" }]);
      expect(stopped()).toBe(0);
      leavePage();
      expect(drafts()).toEqual([]);
      expect(marked()).toEqual(["save"]);
      expect(stopped()).toBe(1);
    } finally {
      await release();
    }
    expect(drafts()).toEqual([]);
    expect(marked()).toEqual(["save"]);
  });

  it("stops listening again once a late save on a removed bar finishes its turn without pagehide", async () => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    bar.remove();
    await locks.idle();
    const release = await locks.hold();
    const remove = vi.spyOn(window, "removeEventListener");
    const stopped = () => remove.mock.calls.filter(([type]) => type === "pagehide").length;
    try {
      bar.evidence = false;
      expect(stopped()).toBe(0);
    } finally {
      await release();
    }
    expect(entries()).toMatchObject([{ id: "save", evidence: false }]);
    expect(stopped()).toBe(1);
  });

  it("sends a draft while the stored ones still wait to be restored", async () => {
    seed(stored("lead"));
    const release = await locks.hold();
    const bar = mount();
    add(bar, "save", "Sent early");
    click(bar, "[data-role=drafts-send]");
    await vi.waitFor(() => expect(bar.draftCount).toBe(0));
    expect(posts).toEqual(["Sent early"]);
    await release();
    expect(texts(bar)).toEqual(["Fake text of lead"]);
    expect(storedTexts()).toEqual(["Fake text of lead"]);
  });

  it.each([
    ["before the bar changes project and back", ["remove", "leave", "return"]],
    ["after the bar changed project, and before it is back", ["leave", "remove", "return"]],
    ["before the bar changes project, and back once the lock is free", ["remove", "leave", "free", "return"]],
    ["after the bar changed project, and back once the lock is free", ["leave", "remove", "free", "return"]],
  ])("does not bring back a draft removed %s", async (_name, steps) => {
    seed(stored("save"));
    const bar = await mounted();
    expect(bar.draftCount).toBe(1);
    const release = await locks.hold();
    for (const step of steps) {
      if (step === "remove") click(bar, "[data-role=draft-remove]");
      else if (step === "free") await release();
      else bar.project = step === "leave" ? "/fake/other" : PROJECT;
    }
    await release();
    expect(bar.draftCount).toBe(0);
    expect(drafts()).toEqual([]);
    expect(marked()).toEqual(["save"]);
  });

  it.each([
    ["not bring back a removed draft from the same text", "Fake text of save", []],
    ["keep another text of a removed draft", "Edited in the other project", ["Edited in the other project"]],
  ])("a project the bar waits to change to does %s", async (_name, text, left) => {
    seed(stored("save"));
    new DraftStore("/fake/other").save([stored("save", { text, ...(left.length > 0 ? { attemptId: "attempt-elsewhere" } : {}) })]);
    const bar = await mounted();
    const release = await locks.hold();
    bar.project = "/fake/other";
    click(bar, "[data-role=draft-remove]");
    await release();
    expect(texts(bar)).toEqual(left);
    expect(new DraftStore("/fake/other").load(9).map((draft) => draft.text)).toEqual(left);
    expect(drafts()).toEqual([]);
    expect(marked()).toEqual(["save"]);
  });

  it.each([
    ["replace its unchanged text", "Fake text of save", ["Edited here"]],
    ["keep another text", "Edited in the other project", ["Edited in the other project", "Edited here"]],
  ])("a draft edited while the bar waits to change project does %s there", async (_name, text, left) => {
    seed(stored("save"));
    new DraftStore("/fake/other").save([stored("save", { text })]);
    const bar = await mounted();
    const release = await locks.hold();
    bar.project = "/fake/other";
    edit(bar, "Edited here");
    await release();
    expect(texts(bar)).toEqual(left);
    expect(new DraftStore("/fake/other").load(9).map((draft) => draft.text)).toEqual(left);
    expect(entries()).toEqual([]);
  });

  it("takes along the drafts of a project it passes through while it waits", async () => {
    seed(stored("save"));
    new DraftStore("/fake/other").save([stored("lead")]);
    const bar = await mounted();
    const release = await locks.hold();
    bar.project = "/fake/other";
    bar.project = PROJECT;
    await release();
    expect(texts(bar)).toEqual(["Fake text of lead", "Fake text of save"]);
    expect(storedTexts()).toEqual(["Fake text of lead", "Fake text of save"]);
    expect(new DraftStore("/fake/other").load(9)).toEqual([]);
  });

  it("does not bring back a draft removed while the bar waits to undo a project change there was no room for", async () => {
    seed(stored("save"));
    const bar = await mounted();
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Fake full storage", "QuotaExceededError");
    });
    bar.project = "/fake/other";
    await locks.idle();
    full.mockRestore();
    expect(storedTexts()).toEqual(["Fake text of save"]);
    const release = await locks.hold();
    bar.project = PROJECT;
    click(bar, "[data-role=draft-remove]");
    await release();
    expect(bar.draftCount).toBe(0);
    expect(drafts()).toEqual([]);
    expect(marked()).toEqual(["save"]);
  });

  it("keeps evidence off that another tab removed while an edit of the draft waits here", async () => {
    seed(stored("save", { evidence: true }));
    const bar = await mounted(true);
    const shown = () => all(bar, "[data-role=draft-evidence-remove]");
    expect(shown()).toHaveLength(1);
    const release = await locks.hold();
    edit(bar, "Edited here");
    otherTab(([draft]) => [{ ...draft!, evidence: false, attemptId: "attempt-elsewhere" }]);
    await release();
    expect(entries()).toMatchObject([{ id: "save", text: "Edited here", evidence: false }]);
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    await locks.idle();
    expect(texts(bar)).toEqual(["Edited here"]);
    expect(shown()).toHaveLength(0);
    expect(entries()).toMatchObject([{ id: "save", text: "Edited here", evidence: false }]);
  });

  describe("two tabs and one draft, in every order", () => {
    const [P, R, Q] = [PROJECT, "/fake/right", "/fake/quiet"];
    type Tab = "A" | "B";
    interface Tabs {
      readonly bars: Readonly<Record<Tab, IterbarBarElement>>;
      /** The stored list of each project. */
      readonly lists: () => Record<"P" | "R" | "Q", StoredDraft[]>;
      readonly run: (step: string) => Promise<void>;
    }

    /** A bar next to the ones that are there, which mounting would return instead. */
    function anotherBar(): IterbarBarElement {
      const bar = document.createElement("iterbar-bar");
      Object.assign(bar, { project: P, evidence: true, daemonUrl: "http://127.0.0.1:4555", token: "0".repeat(64) });
      document.body.append(bar);
      return bar;
    }

    /**
     * Two bars on one origin, as two tabs, and what a user or the browser can do to them, by step:
     * `edit`, `evidence` (removes it), `remove`, `send` (Send all, which collects evidence for 5 s), `to P|R|Q` (project), `reload`;
     * `hold` and `free` another tab's lock; `full R` (its list refuses writes), `quota` (every list does), `blocked` (no
     * storage at all) and `room`; `tell` (both get their storage events); `wait` (4.5 s), `finish` (a send ends) and `week`.
     *
     * Then `look` sees the tabs, and the tabs in `last` send whatever is left: what was filed in the end says which texts were
     * kept, with which evidence, and how often each was filed.
     */
    async function play(steps: readonly string[], { evidence = true, last = ["B", "A"], look }: {
      evidence?: boolean; last?: readonly Tab[]; look?: (tabs: Tabs) => Promise<void>;
    } = {}): Promise<{ filed: string }> {
      const filed = new Map<string, { text: string; feedback: Feedback }>();
      vi.mocked(DaemonConnection.prototype.sendFeedback).mockImplementation(async (draft, _screenshot, file) => {
        const earlier = filed.get(draft.attemptId!);
        // As the daemon's store does: a draft sent again as the same attempt is filed once.
        if (earlier) return earlier.feedback;
        const now = new Date().toISOString();
        const feedback = {
          ...draft, schemaVersion: SCHEMA_VERSION, id: `fake-${filed.size + 1}`, status: "open", screenshot: null, evidence: null, replies: [],
          createdAt: now, updatedAt: now,
        } as unknown as Feedback;
        const text = draft.text!.replace("Fake text of save", "T").replace("Edited in ", "");
        filed.set(draft.attemptId!, { text: `${text}${file ? "+" : ""}`, feedback });
        return feedback;
      });
      vi.spyOn(DaemonConnection.prototype, "batchFeedback").mockResolvedValue([]);
      vi.spyOn(DaemonConnection.prototype, "setBatchSize").mockResolvedValue(undefined as never);
      let refuses: (key: string) => boolean = () => false;
      let unblock = () => {};
      const storage = localStorage;
      const set = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
        if (this === storage && refuses(key)) throw new DOMException("Fake full storage", "QuotaExceededError");
        set.call(this, key, value);
      });
      seed(stored("save", { evidence }));
      const bars = { A: mount(true), B: anotherBar() };
      /** What lets go of the lock, for each time another tab took it or asked for it. */
      const holds: (() => void)[] = [];
      const idle = async () => {
        for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      };
      await idle();
      const listOf = (project: string) => JSON.parse(storage.getItem(draftsStorageKey(project)) ?? "[]") as StoredDraft[];
      const lists = () => ({ P: listOf(P), R: listOf(R), Q: listOf(Q) });
      const tell = () => {
        for (const project of [P, R, Q]) window.dispatchEvent(new StorageEvent("storage", { key: draftsStorageKey(project) }));
      };
      /** Clicks the tab's first `selector`, when its user has one to click. */
      const press = (bar: IterbarBarElement, selector: string) => {
        const [button] = all(bar, selector) as HTMLButtonElement[];
        if (button && !button.disabled) button.click();
      };
      const run = async (step: string): Promise<void> => {
        const [first, action, project] = step.split(" ") as [string, string?, string?];
        const bar = first === "A" || first === "B" ? bars[first] : null;
        if (bar) {
          if (action === "edit") {
            const [button] = all(bar, "[data-role=draft-edit]") as HTMLButtonElement[];
            if (button && !button.disabled) edit(bar, `Edited in ${first}`);
          } else if (action === "evidence") press(bar, "[data-role=draft-evidence-remove]");
          else if (action === "remove") press(bar, "[data-role=draft-remove]");
          else if (action === "reload") {
            bar.remove();
            bars[first as Tab] = anotherBar();
          } else if (action === "to") bar.project = { P, R, Q }[project!]!;
          else {
            press(bar, "[data-role=drafts-send]");
            await vi.advanceTimersByTimeAsync(400);
          }
        } else if (first === "hold") void locks.request("another tab", () => new Promise<void>((resolve) => holds.push(resolve)));
        else if (first === "free") holds.shift()?.();
        else if (first === "full") refuses = (key) => key === draftsStorageKey({ P, R, Q }[action!]!);
        else if (first === "quota") refuses = () => true;
        else if (first === "blocked") {
          const access = vi.spyOn(globalThis, "localStorage", "get").mockImplementation(() => {
            throw new DOMException("Fake refusal", "SecurityError");
          });
          unblock = () => access.mockRestore();
        } else if (first === "room") {
          refuses = () => false;
          unblock();
        }
        else if (first === "tell") tell();
        else if (first === "wait") await vi.advanceTimersByTimeAsync(4500);
        else if (first === "finish") await vi.advanceTimersByTimeAsync(10_000);
        else if (first === "week") vi.setSystemTime(Date.now() + MAX_DRAFT_AGE_MS + 1000);
        else throw new Error(`No step ${step}`);
        await idle();
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        for (const step of steps) await run(step);
        await look?.({ bars, lists, run });
        const end = ["finish", "free", "room", "tell", ...last.flatMap((tab) => [`${tab} send`, "finish", "tell"])];
        for (const step of end) await run(step);
      } finally {
        for (const free of holds) free();
        unblock();
        vi.useRealTimers();
      }
      return { filed: [...filed.values()].map(({ text }) => text).join(" ") || "-" };
    }

    /**
     * What tab B does, with `A` where the other tab acts, and what is filed in the end for each thing A may do there: `T` is the
     * draft's first text, `A` and `B` the texts typed in those tabs, `+` that evidence came with it, `-` that nothing is filed.
     *
     * In the orders with a `week` only B sends what is left. A draft that A sent or removed left a mark, so B lets go of it
     * however old it is; one that is only too old stays in a tab whose list lost it, and goes without evidence as a new attempt.
     */
    const ACTS = [[], ["A evidence"], ["A evidence", "A remove"], ["A remove"], ["A send"], ["A edit"]];
    const TABLE = `
      order                                           | none  | evid. | both  | rem.  | send  | edit
      A                                               | T+    | T     | -     | -     | T+    | A+
      A, B edit                                       | B+    | B     | B     | B     | B+    | A+ B+
      A, tell, B edit                                 | B+    | B     | -     | -     | B+    | B+
      B edit, A                                       | B+    | B     | B     | B+    | B+    | B+ A+
      hold, A, B edit, free                           | B+    | B     | B     | B     | B+    | A+ B+
      hold, B edit, A, free                           | B+    | B     | B     | B+    | B+    | B+ A+
      A, B send                                       | T+    | T     | -     | -     | T+    | A+
      B send, A                                       | T+    | T     | -     | -     | T+    | A+
      hold, A, B send, free                           | T+    | T     | -     | -     | T+    | A+
      A, B send, wait, B to R                         | T+    | T     | -     | -     | T+    | A+
      B send, A, wait, B to R                         | T+    | T     | -     | -     | T+    | T+ A+
      B send, A, wait, B to R, B to P, B to R, B to P | T+    | T     | -     | -     | T+    | T+ A+
      B edit, A, B send, wait, B to R                 | B+    | B     | B     | B+    | B+    | B+ A+
      A, B to R                                       | T+    | T     | -     | -     | T+    | A+
      A, B to R, B to P, B to R, B to P               | T+    | T     | -     | -     | T+    | A+
      B to R, A                                       | T+    | T     | T     | -     | T+    | T+ A
      B to R, A, B to P                               | T+    | T     | T     | -     | T+    | A T+
      hold, B to R, A, free                           | T+    | T     | -     | -     | T+    | T A
      full R, B to R, A, room                         | T+    | T     | -     | -     | T+    | T+ A+
      full R, B to R, A, room, B to P                 | T+    | T     | -     | -     | T+    | A+ T+
      full R, B to R, A, B to Q, room                 | T+    | T     | -     | -     | T+    | T+ A+
      full R, B to R, A, B edit, room                 | B+    | B     | B     | B     | B+    | B+ A+
      full R, B to R, B edit, A, room                 | B+    | B     | B     | B+    | B+    | B+ A+
      full R, B to R, B send, A, room                 | T+    | T     | -     | -     | T+    | T+ A+
      full R, B to R, A, B send, wait, room, B to Q   | T+    | T     | -     | -     | T+    | T+ A+
      full P, A, B edit, room                         | B+    | B     | B+    | B+    | T+ B  | A+ B+
      quota, A, B edit, room                          | B+    | B     | B+    | B+    | T+ B  | A+ B+
      quota, B to R, room, A                          | T+    | T     | -     | -     | T+    | T+ A+
      blocked, A, B edit, room                        | B+    | B     | B+    | B+    | T+ B  | A+ B+
      blocked, A, B to R, room                        | T+    | T     | T+    | T+    | T+    | T+ A+
      hold, A, hold, B edit, free, week, free         | B+    | B     | B     | B     | B+    | A+ B+
      hold, A, hold, B to R, free, week, free         | T     | T     | -     | -     | T     | A
      hold, A, hold, B evidence, free, week, free     | T     | T     | -     | -     | T     | A
      A, week, B edit                                 | B+    | B     | B     | B     | B+    | A+ B+
      A, week, B send                                 | T+    | T     | -     | -     | T+    | A+
      A, week, B to R                                 | T     | T     | -     | -     | T     | A
      week, A, B edit                                 | B+    | B     | B     | B     | B+    | A+ B+
      week, A, B send                                 | T+    | T     | -     | -     | T+    | A+
    `;
    const orders = TABLE.trim().split("\n").slice(1).flatMap((row) => {
      const [order, ...results] = row.split("|").map((cell) => cell.trim());
      return ACTS.map((act, index) => {
        const steps = order!.split(", ").flatMap((step) => (step === "A" ? act : [step]));
        return [steps.join(", ") || "nothing", steps, results[index]!] as const;
      });
    });

    it.each(orders)("%s", async (_name, steps, filed) => {
      expect((await play(steps, steps.includes("week") ? { last: ["B"] } : {})).filed).toBe(filed);
    });

    it.each<[order: string, filed: string, evidence?: boolean]>([
      // Moved away and back, the draft is not B's to remove any more once B let go of it.
      ["A to R, B send, A to P, B to R", "T+"],
      ["B send, A to R, finish, A to P, B to R", "T+"],
      // Both tabs take the evidence off, each on its own: one attempt, filed once.
      ["hold, B to R, A evidence, A send, free", "T"],
      ["hold, A evidence, B evidence, A send, B send, free", "T"],
      // Moved by the other tab while this one sends: to a project this tab does not go to, and to one it does.
      ["B send, A to R, B to Q", "T+"],
      ["B send, A to R, tell, B to R", "T+"],
      // The stored edit of a draft that was too old stays when its evidence is removed, so an older text does not replace it.
      ["B edit, week, B evidence, A edit", "B A"],
      // Sent without evidence from the start, it is the same attempt in every tab, also after a week.
      ["A send, week, B send", "T", false],
      // Sent and answered, with and without the storage event, before the draft is too old and after.
      ["A send, finish, week, B send", "T+"],
      ["A send, finish, tell, week, B send", "T+"],
      ["week, A send, finish, B send", "T+"],
      ["week, A send, finish, tell, B send", "T+"],
      // Sent from another project than the one B knows it in.
      ["A to R, A send, finish, week, B send", "T+"],
      // The text B typed stays, without evidence, though the draft it came from was sent.
      ["A send, finish, B edit", "T+ B"],
    ])("%s files %s", async (order, filed, evidence = true) => {
      expect((await play(order.split(", "), { evidence })).filed).toBe(filed);
    });

    it.each(["week, B send", "A remove, B send", "A remove, week, B send"])("only B sends what is left: %s", async (order) => {
      const { filed } = await play(order.split(", "), { last: ["B"] });
      expect(filed).toBe(order.startsWith("A") ? "-" : "T+");
    });

    it.each([
      // A's edit replaced the text B holds, so what A then does with the edit is about B's text too.
      ["A edit, A send, finish, week, B send", "A+"],
      ["week, A edit, A send, finish, B send", "A+"],
      ["A edit, A remove, week, B send", "-"],
      ["A edit, A to R, A send, finish, week, B send", "A+"],
      // Removed, or sent, before storage had the edit.
      ["week, hold, A edit, A remove, free, B send", "-"],
      ["quota, A edit, A send, finish, room, A to Q, week, B send", "A+"],
      // The page that made the edit was reloaded before it sent or removed it.
      ["A edit, A reload, A send, finish, week, B send", "A+"],
      ["A edit, A reload, A remove, week, B send", "-"],
      // The project A left refused to let go of the text, and got room again before A's edit, after it, or not at all.
      ["full P, A to R, room, A edit, A send, finish, B send", "A+"],
      ["full P, A to R, room, A edit, A remove, B send", "-"],
      ["full P, A to R, A edit, room, A send, finish, B send", "A+"],
      ["full P, A to R, A edit, A send, finish, B send", "A+"],
      // Moved back there by B, it is B's: A does not take it out any more.
      ["full P, A to R, room, B to R, B to P, tell, B send", "T+"],
      // A text B typed is not what A's edit replaced.
      ["A edit, A send, finish, B edit, B send", "A+ B"],
      // B's edit has no room, and neither has the change that takes the sent draft out of B's list.
      ["full P, A to R, B edit, A send, finish, B send", "T+ B"],
    ])("lets go of the text that left, and keeps one that did not: %s", async (order, filed) => {
      expect((await play(order.split(", "), { last: [] })).filed).toBe(filed);
    });

    it("lets go of the text that left when a third tab sent the edit that replaced it", async () => {
      const { filed } = await play([], { last: [], async look({ run }) {
        const third = anotherBar();
        for (const step of ["wait", "A edit"]) await run(step);
        click(third, "[data-role=drafts-send]");
        for (const step of ["finish", "week", "B send"]) await run(step);
      } });
      expect(filed).toBe("A+");
    });

    it("keeps a later revision with the same text when a refused move cleanup can run", async () => {
      await play(["full P", "A to R", "room", "B edit"], { last: [], async look({ bars, lists, run }) {
        edit(bars.B, "Fake text of save");
        await locks.idle();
        const [newer] = lists().P;
        expect(newer).toMatchObject({ text: "Fake text of save", evidence: true });
        expect(newer!.attemptId).not.toBe("attempt-save");
        add(bars.A, "lead", "Added after the move");
        await locks.idle();
        expect(lists().R.map(({ text }) => text)).toEqual(["Fake text of save", "Added after the move"]);
        expect(lists().P).toEqual([newer]);
        await run("tell");
        expect(texts(bars.B)).toEqual(["Fake text of save"]);
      } });
    });

    describe("a send whose answer was lost, found in the store by the next Send all", () => {
      /** B posts the draft and gets no answer; `change` runs; B presses Send all again. */
      async function retryAfter(run: Tabs["run"], change: () => Promise<void>): Promise<void> {
        const send = vi.mocked(DaemonConnection.prototype.sendFeedback);
        const lookup = vi.mocked(DaemonConnection.prototype.batchFeedback);
        const file = send.getMockImplementation()!;
        send.mockImplementationOnce(async function (this: DaemonConnection, ...args) {
          const feedback = await file.apply(this, args);
          lookup.mockRejectedValueOnce(new Error("Fake lost lookup")).mockResolvedValueOnce([feedback]);
          throw new DaemonRequestError("Fake lost answer", null, null, true);
        });
        for (const step of ["B send", "finish"]) await run(step);
        await change();
        for (const step of ["B send", "finish"]) await run(step);
      }

      it("keeps the later revision when a lost send is recovered after an unchanged Save", async () => {
        useLocks(locks = new QueriedLocks());
        const { filed } = await play([], { evidence: false, last: [], async look({ bars, lists, run }) {
          let newer: StoredDraft | undefined;
          await retryAfter(run, async () => {
            await run("A edit");
            await run("tell");
            edit(bars.A, "Fake text of save");
            await locks.idle();
            await run("tell");
            newer = lists().P.find((item) => !isMark(item));
            expect(newer).toMatchObject({ text: "Fake text of save", evidence: false });
            expect(newer!.attemptId).not.toBe("attempt-save");
            expect(texts(bars.B)).toEqual([newer!.text]);
            edit(bars.B, newer!.text);
            await run("hold");
          });
          expect(post()).toHaveBeenCalledTimes(1);
          await run("free");
          expect(lists().P.filter((item) => !isMark(item))).toEqual([newer]);
        } });
        expect(filed).toBe("T");
      });

      it("keeps the later revision with the same wording that another tab stored meanwhile", async () => {
        const asked = new QueriedLocks();
        useLocks(locks = asked);
        const { filed } = await play([], { evidence: false, last: ["A"], async look({ bars, lists, run }) {
          let newer: StoredDraft | undefined;
          await retryAfter(run, async () => {
            await run("A edit");
            edit(bars.A, "Fake text of save");
            await run("tell");
            newer = lists().P.find((item) => !isMark(item));
            expect(newer).toMatchObject({ text: "Fake text of save" });
            expect(newer!.attemptId).not.toBe("attempt-save");
            await run("hold");
          });
          expect(bars.B.draftCount).toBe(0);
          expect(asked.sent).toEqual(new Set(["iterbar:sent:save:attempt-save"]));
          await run("free");
          expect(lists().P.filter((item) => !isMark(item))).toEqual([newer]);
          const revisions = lists().P.filter(isMark).map((mark) => (mark as object as { revision: string }).revision);
          expect(revisions).toContain("attempt-save");
          expect(revisions).not.toContain(newer!.attemptId);
        } });
        expect(filed).toBe("T T");
      });

      it("takes this tab's own edit back to the same wording for that send", async () => {
        const { filed } = await play([], { evidence: false, last: ["A"], async look({ bars, lists, run }) {
          await retryAfter(run, async () => {
            await run("B edit");
            edit(bars.B, "Fake text of save");
            await run("wait");
          });
          expect(bars.B.draftCount).toBe(0);
          // The text that was posted, the edit, and the edit back: each has its mark.
          expect(lists().P.map(isMark)).toEqual([true, true, true]);
        } });
        expect(filed).toBe("T");
      });
    });

    describe("a draft sent after its evidence was removed, while storage refuses every write", () => {
      const sent = ["quota", "B evidence", "B send", "finish"];

      it("is filed once, without evidence, though the other tab sends it once there is room", async () => {
        expect((await play(sent, { last: ["A"] })).filed).toBe("T");
      });

      it.each([
        ["within seconds of there being room", () => vi.advanceTimersByTimeAsync(3000)],
        ["when the page closes", async () => leavePage()],
      ])("is marked %s", async (_name, settle) => {
        await play(sent, { last: [], async look({ bars, lists, run }) {
          expect(lists().P).toMatchObject([{ id: "save", evidence: true }]);
          await run("room");
          await settle();
          await locks.idle();
          expect(lists().P).toEqual([{ id: "save", goneAt: expect.any(Number), revision: attemptWithoutEvidence("attempt-save") }]);
          await run("tell");
          expect(bars.A.draftCount).toBe(0);
        } });
      });
    });

    describe("a draft sent after its evidence was removed, when storage takes writes again before the tab that sent it does", () => {
      it.each([
        ["with evidence", false],
        ["whose evidence is turned off meanwhile", true],
      ])("is not sent by another tab %s", async (_name, turnedOff) => {
        const asked = new QueriedLocks();
        useLocks(asked);
        const { filed } = await play([], { last: [], async look({ bars, lists, run }) {
          // B's own evidence is off, so it posts at once, while A still collects.
          await run("A send");
          await vi.advanceTimersByTimeAsync(3000);
          for (const step of ["quota", "B evidence", "B send"]) await run(step);
          expect(asked.sent).toEqual(new Set([`iterbar:sent:save:${attemptWithoutEvidence("attempt-save")}`]));
          expect(await withSentAttempts((sent) => wasSent("attempt-savx", sent, "lead"))).toBe(false);
          expect(bars.B.draftCount).toBe(0);
          await run("room");
          expect(evidenceLines(bars.A)).not.toEqual(["No evidence attached"]);
          // Its button is not there while A sends.
          if (turnedOff) bars.A.evidence = false;
          // A has the draft still, so its last read is yet to come.
          expect(bars.A.draftCount).toBe(1);
          expect(evidenceLines(bars.A)).toEqual([turnedOff ? "No evidence attached" : expect.stringMatching(/^(?!No evidence)/)]);
          // It comes before B tries again.
          await vi.advanceTimersByTimeAsync(1500);
          expect(bars.A.draftCount).toBe(0);
          expect(lists().P).toMatchObject([{ id: "save", evidence: !turnedOff }]);
          await vi.advanceTimersByTimeAsync(3000);
          expect(lists().P).toEqual([{ id: "save", goneAt: expect.any(Number), revision: attemptWithoutEvidence("attempt-save") }]);
          expect(asked.sent.size).toBe(0);
        } });
        expect(filed).toBe("T");
      });

      it("does not keep another tab's edited text from being sent", async () => {
        useLocks(new QueriedLocks());
        const { filed } = await play(["quota", "B evidence", "B send", "room", "A edit", "A send", "finish"], { last: [] });
        expect(filed.split(" ").map((text) => text.replace("+", "")).sort()).toEqual(["A", "T"]);
      });
    });

    describe("while the daemon has yet to answer the tab that sent a draft", () => {
      /** B posts the draft, `steps` run, and the daemon's answer reaches B. */
      async function answerAfter(run: Tabs["run"], ...steps: string[]): Promise<void> {
        const send = vi.mocked(DaemonConnection.prototype.sendFeedback);
        const file = send.getMockImplementation()!;
        let answer = () => {};
        const answered = new Promise<void>((resolve) => {
          answer = resolve;
        });
        send.mockImplementationOnce(async function (this: DaemonConnection, ...args) {
          const feedback = await file.apply(this, args);
          await answered;
          return feedback;
        });
        for (const step of ["B send", "finish", ...steps]) await run(step);
        answer();
        await run("finish");
      }
      /** The same, with the draft moved to R by A first. */
      const answerAfterMove = (run: Tabs["run"], ...then: string[]) => answerAfter(run, "A to R", ...then);

      it("is filed once when its evidence is removed first, though the turn that marks it has to wait", async () => {
        const asked = new QueriedLocks();
        useLocks(locks = asked);
        const { filed } = await play([], { last: [], async look({ bars, run }) {
          await answerAfter(run, "A evidence", "hold");
          expect(asked.sent).toEqual(new Set(["iterbar:sent:save:attempt-save"]));
          expect(bars.A.draftCount).toBe(1);
          await run("A send");
          expect(bars.A.draftCount).toBe(0);
          await run("free");
          expect(asked.sent.size).toBe(0);
        } });
        expect(filed).toBe("T+");
      });

      it("keeps the first text where another tab moved it when what was sent is an edit storage never took", async () => {
        const { filed } = await play(["full P", "B edit"], { last: ["A"], async look({ lists, run }) {
          await answerAfterMove(run);
          expect(lists().R).toMatchObject([{ text: "Fake text of save", evidence: true }]);
          await run("room");
          await vi.advanceTimersByTimeAsync(3000);
          expect(lists().R).toMatchObject([{ text: "Fake text of save", evidence: true }]);
        } });
        expect(filed).toBe("B+ T+");
      });

      it.each([
        ["is filed once", [], [], "T+"],
        ["is filed once when its evidence is then removed", [], ["A evidence", "A send"], "T+"],
        ["is filed once when the evidence is removed first", ["A evidence"], ["A send"], "T+"],
        ["keeps a text edited there first", ["A edit"], [], "T+ A+"],
        ["keeps a text edited there, also once it is too old", ["A edit"], ["week", "tell"], "T+ A+"],
      ])("%s", async (_name, first, after, filed) => {
        const edited = first.includes("A edit");
        const result = await play([], { last: ["A"], async look({ lists, run }) {
          await answerAfterMove(run, ...first);
          expect(lists().R).toMatchObject(edited ? [{ text: "Edited in A" }] : [{ goneAt: expect.any(Number) }]);
          expect(lists().P).toEqual([{ id: "save", goneAt: expect.any(Number), revision: attemptWithoutEvidence("attempt-save") }]);
          for (const step of after) await run(step);
        } });
        expect(result.filed).toBe(filed);
      });

      it.each([
        ["", []],
        [", also when this tab stores another draft meanwhile", ["add"]],
      ])("keeps the later revision with the same wording that another tab took the evidence off%s", async (_name, meanwhile) => {
        const { filed } = await play([], { last: ["A"], async look({ bars, lists, run }) {
          let newer: StoredDraft | undefined;
          await answerAfter(async (step) => {
            if (step !== "change") return run(step);
            await run("A edit");
            edit(bars.A, "Fake text of save");
            for (const each of ["A evidence", "tell"]) await run(each);
            if (meanwhile.length > 0) add(bars.B, "lead", "Added here");
            await run("tell");
            newer = lists().P.find(({ id }) => id === "save");
            expect(newer).toMatchObject({ text: "Fake text of save", evidence: false });
          }, "change");
          expect(lists().P.filter(isMark)).toEqual([{ id: "save", goneAt: expect.any(Number), revision: "attempt-sav" }]);
          expect(lists().P.find((item) => item.id === "save" && !isMark(item))).toEqual(newer);
          await run("tell");
          expect(texts(bars.A)[0]).toBe("Fake text of save");
        } });
        expect(filed.split(" ").slice(0, 2)).toEqual(["T+", "T"]);
      });

      it("keeps the revision that returns to the original wording after moving", async () => {
        const { filed } = await play([], { last: ["A"], async look({ bars, lists, run }) {
          const send = vi.mocked(DaemonConnection.prototype.sendFeedback);
          const file = send.getMockImplementation()!;
          let answer = () => {};
          const reply = new Promise<void>((resolve) => { answer = resolve; });
          send.mockImplementationOnce(async function (this: DaemonConnection, ...args) {
            const feedback = await file.apply(this, args);
            await reply;
            return feedback;
          });
          await run("B send");
          await run("finish");
          await run("A to R");
          await run("A edit");
          edit(bars.A, "Fake text of save");
          await locks.idle();
          answer();
          await run("finish");
          expect(lists().R).toMatchObject([{ id: "save", text: "Fake text of save" }]);
          expect(lists().R[0]!.attemptId).not.toBe("attempt-save");
        } });
        expect(filed).toBe("T+ T+");
      });

      it("is tried again when that project's list refuses the change", async () => {
        await play([], { last: [], async look({ lists, run }) {
          await answerAfterMove(run, "full R");
          expect(lists().R).toMatchObject([{ text: "Fake text of save" }]);
          await run("room");
          await vi.advanceTimersByTimeAsync(3000);
          expect(lists().R).toEqual([{ id: "save", goneAt: expect.any(Number), revision: attemptWithoutEvidence("attempt-save") }]);
        } });
      });
    });

    it("keeps an unsent edit after the stored version was pruned", async () => {
      const { filed } = await play(["B edit", "week"], { last: ["B"], async look({ bars, lists, run }) {
        const pruner = new DraftStore(P);
        pruner.save([]);
        expect(lists().P).toEqual([]);
        await run("A send");
        await run("finish");
        await run("tell");
        expect(texts(bars.B)).toEqual(["Edited in B"]);
      } });
      expect(filed).toBe("T B");
    });

    it("lets go of a draft that is too old when it is sent from another project", async () => {
      await play(["A to R", "week", "tell", "A send", "finish"], { last: [], async look({ bars }) {
        expect(bars.B.draftCount).toBe(1);
        // Only that project's list has changed.
        window.dispatchEvent(new StorageEvent("storage", { key: draftsStorageKey(R) }));
        await locks.idle();
        expect(bars.B.draftCount).toBe(0);
      } });
    });

    it.each([["sent", ["B send", "finish"]], ["removed", ["B remove"]]])("marks a draft %s while storage refused, after a change of project", async (_name, leave) => {
      await play(["quota", ...leave, "B to Q"], { last: [], async look({ bars, lists, run }) {
        expect(lists().P).toMatchObject([{ text: "Fake text of save" }]);
        await run("B to P");
        expect(bars.B.draftCount).toBe(0);
        await run("B to Q");
        await run("room");
        leavePage();
        await locks.idle();
        expect(lists().P).toEqual([{ id: "save", goneAt: expect.any(Number), revision: attemptWithoutEvidence("attempt-save") }]);
      } });
    });

    it("still marks a draft sent while storage refused once another tab's text of it is in the tray", async () => {
      const asked = new QueriedLocks();
      useLocks(asked);
      const held = new Set(["iterbar:sent:save:attempt-save"]);
      await play(["quota", "A send", "finish", "A to Q", "room", "B edit", "quota", "A to P"], { last: [], async look({ bars, lists, run }) {
        expect(texts(bars.A)).toEqual(["Edited in B"]);
        expect(lists().P).toMatchObject([{ id: "save", text: "Edited in B" }]);
        expect(lists().P).toHaveLength(1);
        expect(asked.sent).toEqual(held);
        await run("room");
        await vi.advanceTimersByTimeAsync(3000);
        const [theirs, mark] = lists().P;
        expect(theirs).toMatchObject({ text: "Edited in B" });
        expect(theirs!.attemptId).not.toBe("attempt-save");
        expect(mark).toEqual({ id: "save", goneAt: expect.any(Number), revision: attemptWithoutEvidence("attempt-save") });
        expect(asked.sent.size).toBe(0);
        // Marked, it is not tried again.
        const asks = vi.spyOn(asked, "request");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(asks).not.toHaveBeenCalled();
        expect(texts(bars.A)).toEqual(["Edited in B"]);
      } });
    });

    describe("evidence removed here that a stored list does not let go of", () => {
      const shown = ({ B }: Tabs["bars"]) => ({
        buttons: evidenceShown(B),
        errors: all(B, ".draft .composer-error").map((line) => line.textContent),
        said: all(B, "[data-role=announce]")[0]!.textContent,
      });
      const refused = { buttons: 1, errors: [expect.stringMatching(/^Evidence not removed everywhere: .* Press Remove evidence to try again\.$/)] };
      /** A moves the draft to R, whose list then refuses B's removal, before B is told of the move. */
      const movedFirst = ["hold", "A to R", "hold", "B evidence", "free", "full R", "free"];
      const said = () => vi.advanceTimersByTimeAsync(100);

      it.each([
        ["in another project", movedFirst, "R"],
        ["in another project, and B is told of the move", [...movedFirst, "tell"], "R"],
        ["in another project, and B is told before its turn", [...movedFirst.slice(0, -1), "tell", "free"], "R"],
        ["in its own project", ["full P", "B evidence"], "P"],
      ] as const)("says so, and a second click tries again: %s", async (_name, steps, list) => {
        await play(steps, { last: [], async look({ bars, lists, run }) {
          await said();
          expect(shown(bars)).toMatchObject(refused);
          expect(shown(bars).said).toMatch(/^Evidence not removed everywhere/);
          expect(lists()[list]).toMatchObject([{ evidence: true }]);
          await run("B evidence");
          expect(shown(bars)).toMatchObject(refused);
          await run("room");
          await run("B evidence");
          await said();
          expect(shown(bars)).toEqual({ buttons: 0, errors: [], said: "Evidence removed from the draft." });
          expect(lists()[list]).toMatchObject([{ evidence: false }]);
        } });
      });

      it.each([
        ["B sends it without, in its own project", ["full P", "B evidence", "B send", "finish"], "T"],
        ["B does not send what A moved, and A does", [...movedFirst, "tell", "B send", "finish", "A send", "finish"], "T+"],
      ])("%s", async (_name, steps, filed) => {
        expect((await play(steps, { last: [] })).filed).toBe(filed);
      });

      it("is removed at once when there is no storage, and so no stored draft", async () => {
        await play(["blocked", "B evidence"], { last: ["B"], async look({ bars }) {
          await said();
          expect(shown(bars)).toEqual({ buttons: 0, errors: [], said: "Evidence removed from the draft." });
        } });
      });
    });
  });

  it("stores a draft at once without locks", () => {
    useLocks(undefined);
    add(mount(), "save", "Stored at once");
    expect(storedTexts()).toEqual(["Stored at once"]);
  });

  it("stores a draft at once when the browser refuses the lock", async () => {
    useLocks({ request: () => Promise.reject(new DOMException("Fake refusal", "SecurityError")) });
    const bar = mount();
    add(bar, "save", "Stored at once");
    await Promise.resolve();
    await Promise.resolve();
    expect(storedTexts()).toEqual(["Stored at once"]);
    const { id: added } = entries()[0]!;
    click(bar, "[data-role=draft-remove]");
    await Promise.resolve();
    await Promise.resolve();
    expect(drafts()).toEqual([]);
    expect(marked()).toEqual([added]);
  });
});
