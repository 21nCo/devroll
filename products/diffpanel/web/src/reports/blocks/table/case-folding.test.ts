import { cleanup, render } from "@testing-library/svelte";
import { validateReviewRequest, type ReviewDecisions } from "diffpanel";
import { afterEach, describe, expect, it } from "vitest";
import ExportView from "../../../export/ExportView.svelte";
import script from "../../../export/inline-script.js?raw";
import { exportFiles, exportScope } from "../../../export/model";
import { matchesFilter } from "./model";

// Synthetic words only: the repository is public. The app and the exported file each carry the folding rule, so the
// same searches run against both.

const CELLS = ["STRA\u1e9eE", "Strasse", "Stra\u00dfe", "ΟΔΟΣ"];
const STREETS = CELLS.slice(0, 3);
const SEARCHES: [query: string, found: string[]][] = [
  ["STRASSE", STREETS],
  ["strasse", STREETS],
  ["stra\u00dfe", STREETS],
  ["STRA\u1e9eE", STREETS],
  ["οδος", ["ΟΔΟΣ"]],
  ["σ", ["ΟΔΟΣ"]],
  ["STRASE", []],
];

/** Draws the export, then runs its script on the bare markup, as in the saved file: no Svelte handler is left on it. */
function openExport(): void {
  const validation = validateReviewRequest({
    schema: "diffpanel.review/1", reviewId: "sample", revision: 1, title: "Sample", ask: "Read.", requestedBy: { agent: "sample-agent" },
    createdAt: "2026-12-16T09:30:00.000Z", groups: [],
    items: [{
      id: "words", type: "report", title: "Words", summary: "Synthetic words.",
      report: { source: "sample-routine", blocks: [{ type: "table", id: "list", title: "List", filter: true, columns: [{ label: "Word" }], rows: CELLS.map((cell) => ({ cells: [cell] })) }] },
    }],
  });
  if (!validation.valid) throw new Error(JSON.stringify(validation.errors));
  const { request } = validation;
  const decisions: ReviewDecisions = {
    schema: "diffpanel.decisions/1", reviewId: "sample", revision: 1, snapshot: "0".repeat(64), state: "open", submittedAt: null,
    decisions: [], open: [], stale: [], summary: "No decisions.",
  };
  const input = { request, decisions, exportedAt: "2026-12-20T09:21:00Z" };
  const { container } = render(ExportView, { request, decisions, scope: exportScope(input), exportedAt: input.exportedAt, files: exportFiles(input) });
  const markup = container.innerHTML;
  cleanup();
  document.body.innerHTML = markup;
  const element = document.createElement("script");
  element.textContent = script;
  document.body.append(element);
}

/** The words still visible after typing `query` into the export's filter box. */
function searchExport(query: string): string[] {
  const input = document.querySelector<HTMLInputElement>("[data-filter]")!;
  input.value = query;
  input.dispatchEvent(new Event("input"));
  return [...document.querySelectorAll<HTMLTableRowElement>("tbody tr:not([hidden]):not([data-empty])")].map((row) => row.cells[0]!.textContent!.trim());
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("the table filter's case folding", () => {
  it.each(SEARCHES)("finds the same words for %s in the app", (query, found) => {
    expect(CELLS.filter((cell) => matchesFilter({ cells: [cell] }, query))).toEqual(found);
  });

  it.each(SEARCHES)("finds the same words for %s in the exported file", (query, found) => {
    openExport();
    expect(searchExport("")).toEqual(CELLS);
    expect(searchExport(query)).toEqual(found);
  });
});
