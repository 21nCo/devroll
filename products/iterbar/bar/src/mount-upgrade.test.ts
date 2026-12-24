// @vitest-environment jsdom
// In a file of its own: the element must not be defined before the one test runs.
import { expect, it, vi } from "vitest";
import { DraftStore } from "./draft-persistence.js";
import { mountIterbarBar } from "./element.js";

it("restores the drafts of the project it is mounted with, not of the one in the page's HTML", () => {
  vi.stubGlobal("CSS", { escape: (value: string) => value }); // jsdom has none
  const draft = (id: string) => ({
    id, text: `Fake text of ${id}`, attemptId: `attempt-${id}`, evidence: false, target: null, pageUrl: "http://localhost:3000/", activeVariants: [],
  });
  const ids = (project: string) => new DraftStore(project).load(100).map(({ id }) => id);
  new DraftStore("/fake/html").save([draft("html")]);
  new DraftStore("/fake/mounted").save([draft("mounted")]);
  document.body.innerHTML = '<iterbar-bar project="/fake/html"></iterbar-bar>';
  expect(customElements.get("iterbar-bar")).toBeUndefined();
  const bar = mountIterbarBar({ project: "/fake/mounted" });
  expect(bar).toBe(document.querySelector("iterbar-bar"));
  expect(bar.project).toBe("/fake/mounted");
  expect(bar.draftCount).toBe(1);
  expect(ids("/fake/html")).toEqual(["html"]);
  expect(ids("/fake/mounted")).toEqual(["mounted"]);
});
