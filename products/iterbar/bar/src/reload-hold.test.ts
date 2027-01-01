// @vitest-environment jsdom
import type { Feedback, FeedbackDraft } from "@iterbar/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonConnection } from "./connection.js";
import { ComposerStore, DraftStore } from "./draft-persistence.js";
import { mountIterbarBar, type IterbarBarElement } from "./element.js";
import { isBusy, ReloadHold, type BusyState } from "./reload-hold.js";

const IDLE: BusyState = { composerOpen: false, composerText: "", drafts: 0, posting: false, sendingBatch: false };

describe("isBusy", () => {
  it("is false for an idle bar, and true for each kind of unfinished work", () => {
    expect(isBusy(IDLE)).toBe(false);
    for (const work of [{ composerOpen: true }, { composerText: "Fake" }, { drafts: 1 }, { posting: true }, { sendingBatch: true }]) {
      expect(isBusy({ ...IDLE, ...work }), JSON.stringify(work)).toBe(true);
    }
  });

  it("is true while the user writes to the built-in agent, and while that agent is in a turn", () => {
    expect(isBusy({ ...IDLE, agentText: false, agentRunning: false })).toBe(false);
    expect(isBusy({ ...IDLE, agentText: true })).toBe(true);
    expect(isBusy({ ...IDLE, agentRunning: true })).toBe(true);
    const onShow = vi.fn();
    let running = true;
    const hold = new ReloadHold({ state: () => ({ ...IDLE, agentRunning: running }), onShow });
    expect(hold.hold()).toBe(true);
    running = false;
    // The held reload still waits for the user once the turn is over.
    expect(hold.hold()).toBe(true);
    expect(onShow).toHaveBeenCalledTimes(1);
  });
});

describe("ReloadHold", () => {
  it("lets an idle bar's reload go, without a chip", () => {
    const onShow = vi.fn();
    const hold = new ReloadHold({ state: () => IDLE, onShow });
    expect(hold.hold()).toBe(false);
    expect(hold.waiting).toBe(false);
    expect(onShow).not.toHaveBeenCalled();
  });

  it("offers three held reloads as one, and one click reloads once", () => {
    const onShow = vi.fn();
    const reload = vi.fn();
    const hold = new ReloadHold({ state: () => ({ ...IDLE, drafts: 1 }), onShow, reload });
    expect([hold.hold(), hold.hold(), hold.hold()]).toEqual([true, true, true]);
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    hold.chip.click();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("holds a further reload while one waits, also once the bar is idle", () => {
    let state: BusyState = { ...IDLE, posting: true };
    const onShow = vi.fn();
    const reload = vi.fn();
    const hold = new ReloadHold({ state: () => state, onShow, reload });
    expect(hold.hold()).toBe(true);
    state = IDLE;
    expect(hold.hold()).toBe(true);
    expect(hold.waiting).toBe(true);
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("the bar", () => {
  const PROJECT = "/fake/project";
  const comment = {
    text: "Fake comment", attemptId: "attempt-fake", evidence: false, pageUrl: "http://localhost:3000/", activeVariants: [], target: null,
  };
  let bar: IterbarBarElement;
  /** Answers the comment being sent. */
  let answer: () => void;

  const role = <T extends HTMLElement = HTMLElement>(name: string) => bar.shadowRoot!.querySelector<T>(`[data-role=${name}]`)!;
  const chips = () => bar.shadowRoot!.querySelectorAll("[data-role=update-ready]");
  const mount = () => {
    bar = mountIterbarBar({ project: PROJECT, daemonUrl: "http://127.0.0.1:4555", token: "0".repeat(64) });
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.spyOn(DaemonConnection.prototype, "start").mockReturnValue(undefined);
    vi.spyOn(DaemonConnection.prototype, "batchFeedback").mockResolvedValue([]);
    vi.spyOn(DaemonConnection.prototype, "sendFeedback").mockImplementation((draft: FeedbackDraft) => new Promise((resolve) => {
      answer = () => resolve({
        ...draft, id: "fake-1", status: "open", screenshot: null, evidence: null, replies: [],
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      } as unknown as Feedback);
    }));
    Element.prototype.scrollIntoView = () => {};
    vi.stubGlobal("CSS", { escape: String });
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("lets a reload go while idle", () => {
    mount();
    expect(bar.holdReload()).toBe(false);
    expect(chips()).toHaveLength(0);
  });

  it("holds reloads while the composer is open: the text stays, and one chip shows and is announced politely", async () => {
    const store = new ComposerStore(PROJECT);
    store.load();
    store.save(comment);
    mount();
    expect([bar.holdReload(), bar.holdReload(), bar.holdReload()]).toEqual([true, true, true]);
    expect(role<HTMLTextAreaElement>("composer-text").value).toBe("Fake comment");
    expect(chips()).toHaveLength(1);
    expect(chips()[0]!.textContent).toBe("Update ready, reload");
    expect((chips()[0] as HTMLButtonElement).tabIndex).toBe(0);
    await vi.waitFor(() => expect(role("announce").textContent).toContain("Update ready"));
    expect(role("announce").getAttribute("aria-live")).toBe("polite");
    // Idle again: the chip stays, and a further reload waits with it.
    role("composer-cancel").click();
    expect(bar.holdReload()).toBe(true);
    expect(chips()).toHaveLength(1);
  });

  it("holds a reload while a comment is being sent, and keeps the chip after it was sent", async () => {
    const store = new ComposerStore(PROJECT);
    store.load();
    store.save(comment);
    mount();
    role("composer-send").click();
    await vi.waitFor(() => expect(DaemonConnection.prototype.sendFeedback).toHaveBeenCalled());
    // Comment mode off leaves only the send in flight.
    bar.commentMode = false;
    expect(bar.holdReload()).toBe(true);
    answer();
    await vi.waitFor(() => expect(bar.shadowRoot!.querySelector<HTMLElement>("[data-section=composer]")!.hidden).toBe(true));
    expect(bar.holdReload()).toBe(true);
    expect(chips()).toHaveLength(1);
  });

  it("holds a reload for a draft in the tray and while Send all runs, and keeps the chip after", async () => {
    new DraftStore(PROJECT).save([{ id: "draft-fake", ...comment }]);
    mount();
    expect(bar.draftCount).toBe(1);
    expect(bar.holdReload()).toBe(true);
    role("drafts-send").click();
    await vi.waitFor(() => expect(DaemonConnection.prototype.sendFeedback).toHaveBeenCalled());
    expect(bar.holdReload()).toBe(true);
    answer();
    await vi.waitFor(() => expect(bar.draftCount).toBe(0));
    expect(bar.holdReload()).toBe(true);
    expect(chips()).toHaveLength(1);
  });
});
