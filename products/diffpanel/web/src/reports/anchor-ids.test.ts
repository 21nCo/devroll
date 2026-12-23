import { cleanup, render } from "@testing-library/svelte";
import type { ReportBlock, ReviewReportItem } from "diffpanel";
import { afterEach, describe, expect, it } from "vitest";
import { anchorId } from "./model";
import ReportDetail from "./ReportDetail.svelte";

// Synthetic reports only: the repository is public.
function report(id: string, blocks: ReportBlock[]): ReviewReportItem {
  return { id, type: "report", title: `Sample report ${id}`, summary: "A synthetic report.", report: { source: "sample-routine", blocks } };
}

afterEach(cleanup);

describe("anchor ids", () => {
  it.each<[string, Parameters<typeof anchorId>, Parameters<typeof anchorId>]>([
    ["a report and an anchor in another report", ["build--log"], ["build", "log"]],
    ["anchors whose hyphens meet the join", ["build-", "log"], ["build", "-log"]],
    ["a decision and an anchor in a report", ["a--b"], ["a", "b"]],
    ["a tilde and an encoded hyphen", ["a~1"], ["a-"]],
  ])("differ for %s", (_name, one, other) => {
    expect(anchorId(...one)).not.toBe(anchorId(...other));
  });

  it("never repeat for any item and anchor made of hyphens, tildes, digits and letters", () => {
    let parts = [""];
    const all: string[] = [];
    for (let length = 1; length <= 3; length += 1) {
      parts = parts.flatMap((part) => ["-", "~", "0", "1", "a"].map((character) => part + character));
      all.push(...parts);
    }
    const ids = all.flatMap((item) => [anchorId(item), ...all.map((at) => anchorId(item, at))]);
    expect(new Set(ids).size).toBe(all.length * (all.length + 1));
  });

  it("stay as they were for ordinary ids", () => {
    expect(anchorId("weekly-pulse")).toBe("r-weekly-pulse");
    expect(anchorId("weekly-pulse", "row-site")).toBe("r-weekly-pulse--row-site");
  });

  it("lead each link to its own target when two reports share a document", () => {
    const items = [
      report("build", [{ type: "text", id: "log", text: "The log block." }]),
      report("build--log", [{ type: "text", text: "The log report." }]),
      report("links", [{ type: "text", text: "Open [the block](r:build#log) or [the report](r:build--log)." }]),
    ];
    for (const item of items) render(ReportDetail, { item, items, mode: "export" });
    const target = (name: string) => {
      const link = [...document.querySelectorAll("a")].find((element) => element.textContent === name)!;
      return document.getElementById(decodeURIComponent(link.getAttribute("href")!.slice(1)));
    };
    const block = target("the block");
    expect(block?.dataset.block).toBe("text");
    expect(block?.textContent).toContain("The log block.");
    expect(target("the report")?.dataset.report).toBe("build--log");
    const ids = [...document.querySelectorAll("[id]")].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
