// @vitest-environment jsdom
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const posted: { type: string }[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("acquireVsCodeApi", () => ({ postMessage: (message: { type: string }) => posted.push(message) }));
  document.body.innerHTML = '<div id="root"></div>';
});

it("has the images checked when it opens a chapter or the overview itself, and when it returns to them", async () => {
  await act(async () => { await import("./index.js"); });
  const chapter = (id: string, itemRefs: string[]) => ({ id, parentId: null, order: 1, title: `Chapter ${id}`, summary: id, itemRefs, keyChanges: [] });
  const item = (id: string) => ({ id, kind: "hunk", filePath: "fake.ts", oldPath: null, status: "modified", ordinal: 0, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, patch: "", contentHash: id });
  const file = { id: "fake", filePath: "fake.ts", oldPath: null, status: "modified", additions: 1, deletions: 1, items: [item("a"), item("b")] };
  const chapters = [chapter("one", ["a"]), chapter("two", ["b"])];
  const run = {
    summary: { runId: "fake-run", repositoryName: "fake", reviewTitle: "Fake review", fileCount: 1, itemCount: 2, chapterCount: 2, status: "ready" },
    manifest: { files: [file], omittedFiles: [] },
    review: { prologue: { complexity: { level: "low", reasoning: "" }, focusAreas: [] }, chapters },
  };
  await act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { type: "selection", payload: { run, chapter: chapters[0] } } })); });
  const press = (name: string) => act(async () => [...document.querySelectorAll("button")].find(({ textContent }) => textContent === name)!.click());
  const checks = () => posted.filter(({ type }) => type === "checkImages").length;
  expect(checks()).toBe(0);
  await press("Chapter two");
  expect(document.querySelector("h1")!.textContent).toBe("Chapter two");
  expect(checks()).toBe(1);
  await press("Review overview");
  expect(checks()).toBe(2);
  await press("All review files");
  expect(checks()).toBe(2);
  await press("Return to chapters");
  expect(checks()).toBe(3);
});
