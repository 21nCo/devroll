// @vitest-environment jsdom
import { SCHEMA_VERSION, type Feedback } from "@iterbar/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonConnection } from "./connection.js";
import { DRAFTS_STORAGE_KEY, DraftStore, draftsStorageKey, inDraftsTurn, type StoredDraft } from "./draft-persistence.js";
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

  request(name: string, work: () => unknown): Promise<unknown> {
    this.names.push(name);
    const done = this.#last.then(work);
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
    expect(entries()).toEqual([]);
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
    expect(entries()).toEqual([]);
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
    click(bar, "[data-role=draft-remove]");
    await Promise.resolve();
    await Promise.resolve();
    expect(entries()).toEqual([]);
  });
});
