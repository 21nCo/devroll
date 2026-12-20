import { cleanup, fireEvent, render } from "@testing-library/svelte";
import type { ReviewReportItem, ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it } from "vitest";
import monday from "../../../../examples/reports/monday-bundle.json";
import ReportDetail from "../ReportDetail.svelte";
import { revealAnchor } from "../model";

const request = monday as ReviewRequest;
const worker = request.items.find((item): item is ReviewReportItem => item.id === "worker-review" && item.type === "report")!;

afterEach(cleanup);

// A reload gives the report new objects with the same content. A linked row must keep its element, and so its focus.
describe("a reload with the same report", () => {
  it("keeps a section that a deep link opened, and the focused row inside it", async () => {
    const { container, rerender } = render(ReportDetail, { item: worker, items: request.items });
    const section = container.querySelector<HTMLDetailsElement>("#r-worker-review--details")!;
    expect(section.open).toBe(false);
    expect(revealAnchor(container, "worker-review", "slow-run")).toBe(true);
    const row = container.querySelector<HTMLElement>("#r-worker-review--slow-run")!;
    expect(section.open).toBe(true);
    expect(document.activeElement).toBe(row);

    await rerender({ item: structuredClone(worker), items: structuredClone(request.items) });

    expect(container.querySelector("#r-worker-review--details")).toBe(section);
    expect(section.open).toBe(true);
    expect(container.querySelector("#r-worker-review--slow-run")).toBe(row);
    expect(document.activeElement).toBe(row);
  });

  it("keeps the owner's toggle of a section, and still follows a changed default", async () => {
    const { container, rerender } = render(ReportDetail, { item: worker, items: request.items });
    const section = container.querySelector<HTMLDetailsElement>("#r-worker-review--details")!;
    section.open = true;
    await fireEvent(section, new Event("toggle"));
    await rerender({ item: structuredClone(worker), items: request.items });
    expect(section.open).toBe(true);

    const changed = structuredClone(worker);
    const block = changed.report.blocks.find((entry) => entry.type === "section" && entry.id === "details");
    if (block?.type === "section") block.collapsed = false;
    section.open = false;
    await fireEvent(section, new Event("toggle"));
    await rerender({ item: changed, items: request.items });
    expect(section.open).toBe(true);
  });
});
