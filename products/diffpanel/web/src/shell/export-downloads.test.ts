import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import monday from "../../../examples/reports/monday-bundle.json";
import { exportUrl, type ExportClient, type ReviewClient, type StoredReview } from "../lib/api";
import { reviewPath } from "../lib/route";
import Shell from "./Shell.svelte";

// Synthetic reviews only: the repository is public.
const bundle = monday as unknown as ReviewRequest;
const ID = bundle.reviewId;
const REPORT = "build-health";

// jsdom cannot follow a link. The address is read when the click's handlers have run, as a browser does. The middle
// button sends `auxclick`.
let requested: string | null;
const stay = (event: Event) => {
  requested = (event.target as Element).closest("a")?.getAttribute("href") ?? null;
  event.preventDefault();
};

beforeEach(() => {
  requested = null;
  window.addEventListener("click", stay);
  window.addEventListener("auxclick", stay);
});
afterEach(() => {
  cleanup();
  window.removeEventListener("click", stay);
  window.removeEventListener("auxclick", stay);
  history.replaceState(null, "", "/");
});

function open(request: ReviewRequest, itemId: string) {
  history.replaceState(null, "", reviewPath(ID, { itemId }));
  const review: StoredReview = { request, decisions: createReviewDecisions(request, "0".repeat(64), []), progress: [], replies: [], cursor: 1 };
  const client: ReviewClient & ExportClient = {
    listReviews: async () => [],
    getReview: async () => review,
    watch: () => () => {},
    writeExport: async () => { throw new Error("Not part of this test"); },
  };
  render(Shell, { client, now: new Date(2026, 11, 17, 12, 0) });
}

async function openSheet(): Promise<HTMLElement> {
  await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
  return screen.findByRole("dialog", { name: "Export" });
}

const address = (dialog: HTMLElement, format: "HTML" | "JSON") =>
  within(dialog).getByRole("link", { name: `Download ${format}` }).getAttribute("href")!;

/** What a click asks the daemon for. The address drawn in the page is the same before and after it. */
async function clicked(dialog: HTMLElement, format: "HTML" | "JSON"): Promise<URLSearchParams> {
  const drawn = address(dialog, format);
  expect(drawn).not.toContain("pair=");
  await fireEvent.click(within(dialog).getByRole("link", { name: `Download ${format}` }));
  const search = new URL(requested!, "http://localhost").searchParams;
  await waitFor(() => expect(address(dialog, format)).toBe(drawn));
  return search;
}

describe("the download links of an open Export sheet", () => {
  it("carry one pair ID, and another one after the sheet is opened again", async () => {
    open(bundle, REPORT);
    const dialog = await openSheet();
    expect(address(dialog, "HTML")).toBe(exportUrl(ID, 1, "html"));
    const html = await clicked(dialog, "HTML");
    const pair = html.get("pair")!;
    expect(pair).toMatch(/^[A-Za-z0-9-]{1,64}$/);
    expect(Object.fromEntries(html)).toEqual({ format: "html", revision: "1", pair });
    expect(Object.fromEntries(await clicked(dialog, "JSON"))).toEqual({ format: "json", revision: "1", pair });
    expect((await clicked(dialog, "HTML")).getAll("pair")).toEqual([pair]);

    await fireEvent.click(within(dialog).getByRole("button", { name: /This report/ }));
    expect(address(dialog, "HTML")).toBe(exportUrl(ID, 1, "html", REPORT));
    expect(Object.fromEntries(await clicked(dialog, "HTML"))).toEqual({ format: "html", revision: "1", report: REPORT, pair });

    await fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Export" })).toBeNull());
    const again = (await clicked(await openSheet(), "HTML")).get("pair");
    expect(again).toMatch(/^[A-Za-z0-9-]{1,64}$/);
    expect(again).not.toBe(pair);
  });

  it("carry the same pair ID for a middle click, and none for a right click", async () => {
    open(bundle, REPORT);
    const dialog = await openSheet();
    const pair = (await clicked(dialog, "HTML")).get("pair")!;
    expect(pair).toMatch(/^[A-Za-z0-9-]{1,64}$/);
    for (const format of ["HTML", "JSON"] as const) {
      const link = within(dialog).getByRole("link", { name: `Download ${format}` });
      const drawn = address(dialog, format);
      await fireEvent(link, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 }));
      expect(requested).toBe(drawn);
      await fireEvent(link, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
      expect(new URL(requested!, "http://localhost").searchParams.getAll("pair")).toEqual([pair]);
      await waitFor(() => expect(address(dialog, format)).toBe(drawn));
    }
  });

  it("name a report with a very long ID by its place in the revision", async () => {
    const place = bundle.items.findIndex((item) => item.id === REPORT);
    const longId = "r".repeat(20_000);
    const report = { ...bundle.items[place]!, id: longId } as ReviewRequest["items"][number];
    open({ ...bundle, items: [...bundle.items, report] }, longId);
    const dialog = await openSheet();
    await fireEvent.click(within(dialog).getByRole("button", { name: /This report/ }));
    expect(address(dialog, "HTML")).toBe(`/api/reviews/${ID}/export?format=html&revision=1&item=${bundle.items.length}`);
    expect(Object.fromEntries(await clicked(dialog, "JSON"))).toMatchObject({ format: "json", item: String(bundle.items.length) });
  });
});

describe("exportUrl", () => {
  it("gives the report's place for an encoded ID over 2,048 characters, and today's address up to there", () => {
    const start = "/api/reviews/r1/export?format=html&revision=3";
    expect(exportUrl("r1", 3, "html", "r".repeat(20_000), { item: 5 })).toBe(`${start}&item=5`);
    expect(exportUrl("r1", 3, "html", "r".repeat(2_049), { item: 0 })).toBe(`${start}&item=0`);
    expect(exportUrl("r1", 3, "html", "r".repeat(2_048), { item: 5 })).toBe(`${start}&report=${"r".repeat(2_048)}`);
    // Three bytes, nine characters once encoded.
    expect(exportUrl("r1", 3, "html", "雪".repeat(228), { item: 5 })).toBe(`${start}&item=5`);
    expect(exportUrl("r1", 3, "html", "build-health", { item: 5 })).toBe(`${start}&report=build-health`);
  });
});
