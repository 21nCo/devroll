import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import monday from "../../../examples/reports/monday-bundle.json";
import viteWeek from "../../../examples/reports/vite-week.json";
import { exportFiles } from "../export/model";
import { exportPlan } from "../export/sheet/model";
import { createReviewClient, exportUrl, type ExportClient, type ExportWritten, type ReviewClient, type StoredReview } from "../lib/api";
import { reviewPath } from "../lib/route";
import Shell from "./Shell.svelte";

// Synthetic reviews only: the repository is public.
const bundle = monday as unknown as ReviewRequest;
const vite = viteWeek as unknown as ReviewRequest;
const ID = bundle.reviewId;
const DECISION = bundle.items.find((item) => item.type !== "report")!;

function stored(request: ReviewRequest): StoredReview {
  return { request, decisions: createReviewDecisions(request, "0".repeat(64), []), progress: [], replies: [], cursor: 1 };
}

const written = (reportId?: string): ExportWritten => {
  const files = exportFiles({ request: bundle, reportId, revisioned: true });
  return { revision: 1, directory: "/data/Diffpanel/exports", files, paths: { html: `/data/Diffpanel/exports/${files.html}`, json: `/data/Diffpanel/exports/${files.json}` } };
};

/** A daemon stand-in that can write exports; leave `writeExport` out for a page that cannot. */
function open(path: string, request = bundle, exporter: ExportClient["writeExport"] | null = vi.fn(async (_id, _revision, reportId) => written(reportId))) {
  history.replaceState(null, "", path);
  const review = stored(request);
  const client: ReviewClient & Partial<ExportClient> = {
    listReviews: async () => [],
    getReview: async () => review,
    watch: () => () => {},
    ...(exporter ? { writeExport: exporter } : {}),
  };
  render(Shell, { client, now: new Date(2026, 11, 17, 12, 0) });
  return exporter;
}

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

const sheet = () => screen.findByRole("dialog", { name: "Export" });
const link = (dialog: HTMLElement, name: RegExp) => within(dialog).getByRole("link", { name }) as HTMLAnchorElement;

describe("the Export sheet from the review header", () => {
  it("opens on the whole review, with both files, their names and the download links", async () => {
    open(reviewPath(ID, { itemId: DECISION.id }));
    await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
    const dialog = await sheet();
    const files = exportFiles({ request: bundle, revisioned: true });
    expect(files).toEqual({ html: `${ID}-r1.html`, json: `${ID}-r1.json` });
    expect(within(dialog).getByTestId("html-name").textContent).toBe(files.html);
    expect(within(dialog).getByTestId("json-name").textContent).toBe(files.json);
    expect(link(dialog, /Download HTML/).getAttribute("href")).toBe(exportUrl(ID, 1, "html"));
    expect(link(dialog, /Download HTML/).getAttribute("download")).toBe(files.html);
    expect(link(dialog, /Download JSON/).getAttribute("href")).toBe(exportUrl(ID, 1, "json"));
    expect(link(dialog, /Download JSON/).getAttribute("download")).toBe(files.json);
    expect(dialog.textContent).toContain("5 reports, 3 decisions");
    // A decision is on screen, so there is no report to choose instead of the whole review.
    expect(within(dialog).queryByRole("group", { name: "What to export" })).toBeNull();
  });

  it("offers this report as the other scope when a report is on screen, and the files follow the choice", async () => {
    open(reviewPath(ID, { itemId: "build-health" }));
    await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
    const dialog = await sheet();
    const scope = within(dialog).getByRole("group", { name: "What to export" });
    expect(within(scope).getByRole("button", { name: /Whole review/ }).getAttribute("aria-pressed")).toBe("true");
    expect(link(dialog, /Download HTML/).getAttribute("href")).toBe(exportUrl(ID, 1, "html"));

    await fireEvent.click(within(scope).getByRole("button", { name: /This report/ }));
    expect(within(scope).getByRole("button", { name: /This report/ }).getAttribute("aria-pressed")).toBe("true");
    expect(within(dialog).getByTestId("html-name").textContent).toBe(`${ID}-r1-build-health.html`);
    expect(link(dialog, /Download HTML/).getAttribute("href")).toBe(exportUrl(ID, 1, "html", "build-health"));
    expect(link(dialog, /Download JSON/).getAttribute("href")).toBe(exportUrl(ID, 1, "json", "build-health"));
    expect(link(dialog, /Download JSON/).getAttribute("download")).toBe(`${ID}-r1-build-health.json`);
    expect(dialog.textContent).toContain("1 report");
    expect(dialog.textContent).not.toContain("decision with");
  });

  it("closes on Escape and on the close button, and puts focus back on the Export button", async () => {
    open(reviewPath(ID, { itemId: DECISION.id }));
    const button = await screen.findByRole("button", { name: /^Export$/ });
    button.focus();
    await fireEvent.click(button);
    const dialog = await sheet();
    await fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Export" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(button));
    await fireEvent.click(button);
    await fireEvent.click(within(await sheet()).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Export" })).toBeNull());
  });

  it("puts focus back on the button that was clicked, even when the browser did not focus it", async () => {
    open(reviewPath(ID, { itemId: "build-health" }));
    const json = await screen.findByRole("button", { name: /JSON/ });
    const footer = await screen.findByRole("button", { name: /Export this report/ });
    // Safari does not focus a button on a mouse click: something else keeps focus.
    json.focus();
    await fireEvent.click(footer);
    await fireEvent.keyDown(await sheet(), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(footer));
  });

  it("keeps exporting the revision and report it was opened on while the review refreshes behind it", async () => {
    history.replaceState(null, "", reviewPath(ID, { itemId: "build-health" }));
    let current = stored(bundle);
    let notify: (() => void) | undefined;
    const client: ReviewClient & ExportClient = {
      listReviews: async () => [],
      getReview: async () => current,
      watch: (_id, _cursor, handlers) => { notify = () => handlers.onevent({ kind: "reopened", itemId: null, sequence: 2, reviewId: ID, revision: 2, createdAt: "2026-12-20T10:00:00.000Z" }); return () => {}; },
      writeExport: vi.fn(async () => written()),
    };
    render(Shell, { client, now: new Date(2026, 11, 17, 12, 0) });
    await fireEvent.click(await screen.findByRole("button", { name: /Export this report/ }));
    const dialog = await sheet();
    // A new revision arrives without that report.
    const next: ReviewRequest = { ...bundle, revision: 2, items: bundle.items.filter((item) => item.id !== "build-health") };
    current = stored(next);
    notify!();
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, hidden: true }).textContent).toBe(next.title));
    await waitFor(() => expect(document.body.textContent).toContain("revision 2"));
    expect(within(dialog).getByTestId("html-name").textContent).toBe(`${ID}-r1-build-health.html`);
    expect(link(dialog, /Download HTML/).getAttribute("href")).toBe(exportUrl(ID, 1, "html", "build-health"));
  });

  it("is not offered by a page that cannot write exports", async () => {
    open(reviewPath(ID, { itemId: DECISION.id }), bundle, null);
    await screen.findByRole("button", { name: /JSON/ });
    expect(screen.queryByRole("button", { name: /Export/ })).toBeNull();
  });

  it("is offered on a standalone report too, which is its own whole review", async () => {
    open(reviewPath(vite.reviewId), vite);
    await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
    const dialog = await sheet();
    expect(within(dialog).queryByRole("group", { name: "What to export" })).toBeNull();
    expect(within(dialog).getByTestId("html-name").textContent).toBe(`${vite.reviewId}-r${vite.revision}.html`);
  });
});

describe("the Export sheet from a report's footer", () => {
  it("opens on this report", async () => {
    open(reviewPath(ID, { itemId: "build-health" }));
    await fireEvent.click(await screen.findByRole("button", { name: /Export this report/ }));
    const dialog = await sheet();
    expect(within(dialog).getByRole("button", { name: /This report/ }).getAttribute("aria-pressed")).toBe("true");
    expect(within(dialog).getByTestId("html-name").textContent).toBe(`${ID}-r1-build-health.html`);
    expect(link(dialog, /Download HTML/).getAttribute("href")).toBe(exportUrl(ID, 1, "html", "build-health"));
    // The owner can still take the whole review.
    await fireEvent.click(within(dialog).getByRole("button", { name: /Whole review/ }));
    expect(link(dialog, /Download HTML/).getAttribute("href")).toBe(exportUrl(ID, 1, "html"));
  });

  it("is not in a decision's detail", async () => {
    open(reviewPath(ID, { itemId: DECISION.id }));
    await screen.findByRole("button", { name: /^Export$/ });
    expect(screen.queryByRole("button", { name: /Export this report/ })).toBeNull();
  });
});

describe("saving to the exports folder", () => {
  it("writes the scope that is chosen and shows where the files went", async () => {
    const writeExport = open(reviewPath(ID, { itemId: "build-health" }))!;
    await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
    const dialog = await sheet();
    await fireEvent.click(within(dialog).getByRole("button", { name: /Save to the exports folder/ }));
    const done = await within(dialog).findByTestId("written");
    expect(writeExport).toHaveBeenLastCalledWith(ID, 1, undefined);
    expect(within(done).getByTestId("written-directory").textContent).toBe("/data/Diffpanel/exports");
    expect(done.textContent).toContain(`${ID}-r1.html`);
    expect(done.textContent).toContain(`${ID}-r1.json`);

    // Another scope is another export: what was written says nothing about it.
    await fireEvent.click(within(dialog).getByRole("button", { name: /This report/ }));
    expect(within(dialog).queryByTestId("written")).toBeNull();
    await fireEvent.click(within(dialog).getByRole("button", { name: /Save to the exports folder/ }));
    await within(dialog).findByTestId("written");
    expect(writeExport).toHaveBeenLastCalledWith(ID, 1, "build-health");
  });

  it("shows a save only for the scope it was asked for, even when it answers after the scope changed", async () => {
    let answer!: (value: ExportWritten) => void;
    const writeExport = vi.fn<ExportClient["writeExport"]>(() => new Promise((resolve) => { answer = resolve; }));
    open(reviewPath(ID, { itemId: "build-health" }), bundle, writeExport);
    await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
    const dialog = await sheet();
    await fireEvent.click(within(dialog).getByRole("button", { name: /Save to the exports folder/ }));
    await fireEvent.click(within(dialog).getByRole("button", { name: /This report/ }));
    answer(written());
    await waitFor(() => expect(writeExport).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    // The whole-review files were written; the sheet shows the report, which was not.
    expect(within(dialog).queryByTestId("written")).toBeNull();
    await fireEvent.click(within(dialog).getByRole("button", { name: /Whole review/ }));
    expect(within(await screen.findByRole("dialog", { name: "Export" })).getByTestId("written").textContent).toContain(`${ID}-r1.html`);
  });

  it("shows why a write failed, and lets the owner try again", async () => {
    const writeExport = vi.fn<ExportClient["writeExport"]>()
      .mockRejectedValueOnce(new Error("The exports folder is not writable."))
      .mockResolvedValueOnce(written());
    open(reviewPath(ID, { itemId: DECISION.id }), bundle, writeExport);
    await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
    const dialog = await sheet();
    await fireEvent.click(within(dialog).getByRole("button", { name: /Save to the exports folder/ }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("The exports folder is not writable.");
    expect(within(dialog).queryByTestId("written")).toBeNull();
    await fireEvent.click(within(dialog).getByRole("button", { name: /Save to the exports folder/ }));
    await within(dialog).findByTestId("written");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(within(dialog).getByRole("button", { name: /Save again/ })).toBeTruthy();
  });
});

describe("the export client", () => {
  it("asks for a file by review, revision, format and report, with the review ID in one path segment", () => {
    expect(exportUrl("a/b c", 3, "html")).toBe("/api/reviews/a%2Fb%20c/export?format=html&revision=3");
    expect(exportUrl("..", 1, "json", "r 1")).toBe("/api/reviews/:../export?format=json&revision=1&report=r+1");
  });

  it("posts the revision and the report to the export route and returns what the daemon wrote", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(written("build-health")), { status: 200 }));
    const client = createReviewClient(fetcher);
    expect(await client.writeExport(ID, 4, "build-health")).toEqual(written("build-health"));
    const [path, init] = fetcher.mock.calls[0]!;
    expect(path).toBe(`/api/reviews/${ID}/export`);
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(init!.body as string)).toEqual({ revision: 4, reportId: "build-health" });
    await client.writeExport(ID, 4);
    expect(JSON.parse(fetcher.mock.calls[1]![1]!.body as string)).toEqual({ revision: 4 });
  });

  it("names the files the same way the exporter does", () => {
    expect(exportPlan({ request: bundle }, "report", "build-health").files).toEqual(exportFiles({ request: bundle, reportId: "build-health", revisioned: true }));
  });
});
