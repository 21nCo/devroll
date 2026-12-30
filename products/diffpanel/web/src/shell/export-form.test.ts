import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, type ReviewDecisionItem, type ReviewRequest } from "diffpanel";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import monday from "../../../examples/reports/monday-bundle.json";
import exportSheetSource from "../export/sheet/ExportSheet.svelte?raw";
import { formReason } from "../export/sheet/model";
import { createReviewClient, type ExportClient, type ExportForm, type ReviewClient, type StoredReview } from "../lib/api";
import { reviewPath } from "../lib/route";
import Shell from "./Shell.svelte";

// Synthetic review only: the repository is public. The Monday example with one screenshot pair on its first decision.
const bundle = structuredClone(monday) as unknown as ReviewRequest;
const ID = bundle.reviewId;
(bundle.items.find((item) => item.type !== "report") as ReviewDecisionItem).evidence = [{
  type: "screenshots", id: "shots", title: "Sample", for: { items: ["hunk-1"] },
  shots: [{ id: "one", label: "One", viewport: { width: 1440, height: 900 }, theme: "light", before: `sha256:${"a".repeat(64)}`, after: `sha256:${"b".repeat(64)}` }],
}];
const SMALL: ExportForm = { form: "file", screenshots: 12, imageBytes: 3_240_000 };
const LARGE: ExportForm = { form: "bundle", screenshots: 96, imageBytes: 31_420_000 };

async function open(exportForm: ExportClient["exportForm"], saved: Partial<ExportForm> = {}, savedName?: string) {
  history.replaceState(null, "", reviewPath(ID, { itemId: "build-health" }));
  const review: StoredReview = { request: bundle, decisions: createReviewDecisions(bundle, "0".repeat(64), []), progress: [], replies: [], cursor: 1 };
  const client: ReviewClient & ExportClient = {
    listReviews: async () => [],
    getReview: async () => review,
    watch: () => () => {},
    writeExport: async () => {
      const files = savedName
        ? { html: savedName, json: `${savedName}.json` }
        : { html: `${ID}-r1.${saved.form === "bundle" ? "zip" : "html"}`, json: `${ID}-r1.json` };
      return { revision: 1, directory: "/data", files, paths: files, ...saved };
    },
    ...(exportForm ? { exportForm } : {}),
  };
  render(Shell, { client, now: new Date(2026, 11, 17, 12, 0) });
  await fireEvent.click(await screen.findByRole("button", { name: /^Export$/ }));
  return screen.findByRole("dialog", { name: "Export" });
}

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

const reason = (dialog: HTMLElement) => within(dialog).queryByTestId("export-form")?.textContent;
const page = (dialog: HTMLElement) => ({
  name: within(dialog).getByTestId("html-name").textContent,
  download: within(dialog).getByRole("link", { name: /Download (HTML|ZIP)/ }).getAttribute("download"),
  label: within(dialog).getByRole("link", { name: /Download (HTML|ZIP)/ }).textContent,
});

const params = (url: string) => new URL(url, "http://localhost").searchParams;

async function clickDownload(link: HTMLElement) {
  link.addEventListener("click", (event) => event.preventDefault(), { once: true });
  await fireEvent.click(link);
  return params(link.getAttribute("href")!);
}

async function returnToWholeReview(dialog: HTMLElement) {
  await fireEvent.click(within(dialog).getByRole("button", { name: /This report/ }));
  await fireEvent.click(within(dialog).getByRole("button", { name: /Whole review/ }));
}

describe("the form of an export in the Export sheet", () => {
  it("is one file while its images are within the limit, and says why", async () => {
    const dialog = await open(async () => SMALL);
    await waitFor(() => expect(reason(dialog)).toBe("One file, because the images of its 12 screenshots take 3.2 MB. Over 25 MB it becomes a ZIP file."));
    expect(page(dialog)).toEqual({ name: `${ID}-r1.html`, download: `${ID}-r1.html`, label: "Download HTML" });
    expect(dialog.textContent).toContain("styles and fonts are inside the file");
  });

  it("is a ZIP file over the limit, and says why and how to open it", async () => {
    const dialog = await open(async () => LARGE);
    await waitFor(() => expect(reason(dialog)).toBe("ZIP file, because the images of its 96 screenshots take 31.4 MB. One file holds up to 25 MB."));
    expect(page(dialog)).toEqual({ name: `${ID}-r1.zip`, download: `${ID}-r1.zip`, label: "Download ZIP" });
    expect(dialog.textContent).toContain("Unzip it and open review.html");
    expect(dialog.textContent).not.toContain("styles and fonts are inside the file");
  });

  it("is asked for once, with the pair of the downloads, and only for a scope that shows screenshots", async () => {
    const exportForm = vi.fn<NonNullable<ExportClient["exportForm"]>>(async () => LARGE);
    const dialog = await open(exportForm);
    await waitFor(() => expect(page(dialog).label).toBe("Download ZIP"));
    const asked = new URL(exportForm.mock.calls[0]![0], "http://localhost").searchParams;
    expect(Object.fromEntries(asked)).toEqual({ format: "form", revision: "1", pair: expect.stringMatching(/^[0-9a-f]{32}$/) });
    // A report on its own shows no screenshots, so it is always one file.
    await fireEvent.click(within(dialog).getByRole("button", { name: /This report/ }));
    expect(reason(dialog)).toBe("One HTML file because this export has no screenshots.");
    expect(page(dialog).label).toBe("Download HTML");
    expect(exportForm).toHaveBeenCalledTimes(1);
  });

  it("states the rule while the size is not known, and when the daemon cannot say it", async () => {
    let refuse!: (error: Error) => void;
    const dialog = await open(() => new Promise((_resolve, reject) => { refuse = reject; }));
    const rule = "Up to 25 MB of images stay inside one HTML file; more make it a ZIP file.";
    const download = within(dialog).getByRole("link", { name: "Download export" });
    expect(download.getAttribute("download")).toBe("");
    expect(dialog.textContent).toContain("If you get a ZIP file");
    expect(reason(dialog)).toBe(`Checking the size of the images. ${rule}`);
    refuse(new Error("format must be html or json"));
    await waitFor(() => expect(reason(dialog)).toBe(rule));
    expect(within(dialog).getByRole("link", { name: "Download export" })).toBe(download);
    cleanup();
    expect(reason(await open(undefined))).toBe(rule);
  });

  it("shows the actual paired download form after a preview with missing images", async () => {
    const preview = vi.fn().mockResolvedValueOnce({ ...SMALL, incomplete: true }).mockResolvedValueOnce(LARGE);
    const dialog = await open(preview);
    await waitFor(() => expect(reason(dialog)).not.toContain("Checking"));
    const download = within(dialog).getByRole("link", { name: "Download export" });
    download.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await fireEvent.click(download);
    expect(preview.mock.calls[1]?.[0]).toContain("&download=1");
    await waitFor(() => expect(page(dialog).label).toBe("Download ZIP"));
  });

  it("keeps the preview open at click time and cancels all pending form requests on scope change or close", async () => {
    const replies: Array<(form: ExportForm) => void> = [];
    const preview = vi.fn<NonNullable<ExportClient["exportForm"]>>(() =>
      new Promise<ExportForm>((resolve) => { replies.push(resolve); }));
    const dialog = await open(preview);
    const link = within(dialog).getByRole("link", { name: "Download export" });
    const clicked = await clickDownload(link);
    const [previewUrl, previewSignal] = preview.mock.calls[0]!;
    const [downloadUrl] = preview.mock.calls[1]!;
    expect(previewSignal?.aborted).toBe(false);
    expect(clicked.get("pair")).toBe(params(previewUrl).get("pair"));
    expect(params(downloadUrl).get("attempt")).toBe(clicked.get("attempt"));
    expect(params(downloadUrl).get("download")).toBe("1");

    replies[1]!(LARGE);
    await within(dialog).findByRole("link", { name: "Download ZIP" });
    replies[0]!(SMALL);
    await tick();
    expect(page(dialog).label).toBe("Download ZIP");

    await returnToWholeReview(dialog);
    await clickDownload(within(dialog).getByRole("link", { name: /Download (export|ZIP)/ }));
    expect(preview.mock.calls.slice(2).map(([, signal]) => signal?.aborted)).toEqual([false, false]);
    await fireEvent.click(within(dialog).getByRole("button", { name: /This report/ }));
    expect(preview.mock.calls.slice(2).map(([, signal]) => signal?.aborted)).toEqual([true, true]);

    await fireEvent.click(within(dialog).getByRole("button", { name: /Whole review/ }));
    await clickDownload(within(dialog).getByRole("link", { name: /Download (export|ZIP)/ }));
    expect(preview.mock.calls.slice(4).map(([, signal]) => signal?.aborted)).toEqual([false, false]);
    await fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(preview.mock.calls.slice(4).map(([, signal]) => signal?.aborted)).toEqual([true, true]);
  });

  it("keeps a complete ZIP paired with its JSON after switching scopes", async () => {
    const preview = vi.fn().mockResolvedValue(LARGE);
    const dialog = await open(preview);
    const download = await within(dialog).findByRole("link", { name: "Download ZIP" });
    const zip = await clickDownload(download);
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));

    await returnToWholeReview(dialog);
    await within(dialog).findByRole("link", { name: "Download ZIP" });
    const json = await clickDownload(within(dialog).getByRole("link", { name: "Download JSON" }));
    expect(json.get("pair")).toBe(zip.get("pair"));
    expect(params(preview.mock.calls[2]![0]).get("pair")).toBe(zip.get("pair"));
  });

  it("gives each page click and its form check one attempt without changing the paired JSON or copied link", async () => {
    const preview = vi.fn<NonNullable<ExportClient["exportForm"]>>(async () => LARGE);
    const dialog = await open(preview);
    const link = await within(dialog).findByRole("link", { name: "Download ZIP" });
    const copied = link.getAttribute("href");
    expect(Object.fromEntries(params(copied!))).toEqual({ format: "html", revision: "1" });
    const first = await clickDownload(link);
    const second = await clickDownload(link);
    const pair = params(preview.mock.calls[0]![0]).get("pair");
    for (const [index, clicked] of [first, second].entries()) {
      const attempt = clicked.get("attempt");
      expect(attempt).toMatch(/^[0-9a-f]{32}$/);
      expect(clicked.get("pair")).toBe(pair);
      expect(Object.fromEntries(params(preview.mock.calls[index + 1]![0]))).toEqual({
        format: "form", revision: "1", pair, attempt, download: "1",
      });
    }
    expect(first.get("attempt")).not.toBe(second.get("attempt"));
    await waitFor(() => expect(link.getAttribute("href")).toBe(copied));
    const json = await clickDownload(within(dialog).getByRole("link", { name: "Download JSON" }));
    expect(Object.fromEntries(json)).toEqual({ format: "json", revision: "1", pair });
    expect(preview).toHaveBeenCalledTimes(3);
  });

  it("keeps one pair ID when the scope changes during the download form request", async () => {
    let reply!: (form: ExportForm) => void;
    const pending = new Promise<ExportForm>((resolve) => { reply = resolve; });
    const preview = vi.fn<NonNullable<ExportClient["exportForm"]>>()
      .mockResolvedValue(LARGE).mockResolvedValueOnce(LARGE).mockReturnValueOnce(pending);
    const dialog = await open(preview);
    const download = await within(dialog).findByRole("link", { name: "Download ZIP" });
    const original = await clickDownload(download);
    expect(params(preview.mock.calls[1]![0]).get("download")).toBe("1");
    expect(original.get("pair")).toBe(params(preview.mock.calls[0]![0]).get("pair"));
    await fireEvent.click(within(dialog).getByRole("button", { name: /This report/ }));
    expect(preview.mock.calls[1]![1]?.aborted).toBe(true);
    const report = await clickDownload(within(dialog).getByRole("link", { name: "Download JSON" }));
    expect(report.get("pair")).toBe(original.get("pair"));
    expect(report.get("report")).toBe("build-health");
    await fireEvent.click(within(dialog).getByRole("button", { name: /Whole review/ }));
    const returned = params(preview.mock.calls[2]![0]);
    expect(returned.has("download")).toBe(false);
    expect(returned.get("pair")).toBe(original.get("pair"));
    reply(SMALL);
    const restored = await within(dialog).findByRole("link", { name: "Download ZIP" });
    expect((await clickDownload(restored)).get("pair")).toBe(original.get("pair"));
    const json = await clickDownload(within(dialog).getByRole("link", { name: "Download JSON" }));
    expect(json.get("pair")).toBe(original.get("pair"));
    expect(json.has("report")).toBe(false);
  });

  it("shows the saved filename while a download of unknown form stays neutral", async () => {
    const zip = `${ID}-r1 (1).zip`;
    const dialog = await open(undefined, LARGE, zip);
    await fireEvent.click(within(dialog).getByRole("button", { name: /Save to the exports folder/ }));
    const saved = await within(dialog).findByTestId("written");
    expect(within(saved).getByText(zip)).toBeTruthy();
    expect(within(saved).getByText(`${zip}.json`)).toBeTruthy();
    expect(reason(dialog)).toContain("Up to 25 MB");
    expect(within(dialog).getByRole("link", { name: "Download export" }).getAttribute("download")).toBe("");
  });

  it("shows both numbered names returned by the daemon when saving a ZIP", async () => {
    const zip = `${ID}-r1 (2).zip`;
    const dialog = await open(async () => LARGE, LARGE, zip);
    await fireEvent.click(within(dialog).getByRole("button", { name: /Save to the exports folder/ }));
    const saved = await within(dialog).findByTestId("written");
    expect(within(saved).getByText(zip)).toBeTruthy();
    expect(within(saved).getByText(`${zip}.json`)).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: "Download ZIP" }).getAttribute("download")).toBe(`${ID}-r1.zip`);
  });

  it("explains the saved ZIP using its own metadata when the download preview is incomplete", async () => {
    const dialog = await open(async () => ({ ...SMALL, incomplete: true }), LARGE);
    await waitFor(() => expect(reason(dialog)).toMatch(/^Up to 25 MB/));
    await fireEvent.click(within(dialog).getByRole("button", { name: /Save to the exports folder/ }));

    expect((await within(dialog).findByTestId("written")).textContent).toContain(
      "ZIP file, because the images of its 96 screenshots take 31.4 MB. One file holds up to 25 MB.",
    );
    expect(reason(dialog)).toMatch(/^Up to 25 MB/);
    expect(within(dialog).getByRole("link", { name: "Download export" }).getAttribute("download")).toBe("");
  });

  it("explains why saving with all screenshots missing produced HTML", async () => {
    const saved = { form: "file", screenshots: 0, imageBytes: 0 } as const;
    const dialog = await open(async () => ({ ...saved, incomplete: true }), saved);
    await waitFor(() => expect(reason(dialog)).toMatch(/^Up to 25 MB/));
    await fireEvent.click(within(dialog).getByRole("button", { name: /Save to the exports folder/ }));
    const confirmation = await within(dialog).findByTestId("written");
    expect(confirmation.textContent).toContain(`${ID}-r1.html`);
    expect(confirmation.textContent).toContain("One file: the image library has none of its screenshots.");
  });

  it("refreshes an incomplete download even after saving the HTML file", async () => {
    const preview = vi.fn().mockResolvedValueOnce({ ...SMALL, incomplete: true }).mockResolvedValueOnce(LARGE);
    const dialog = await open(preview, SMALL);
    await waitFor(() => expect(reason(dialog)).not.toContain("Checking"));
    await fireEvent.click(within(dialog).getByRole("button", { name: /Save to the exports folder/ }));
    const saved = await within(dialog).findByTestId("written");
    expect(saved.textContent).toContain(`${ID}-r1.html`);

    const download = within(dialog).getByRole("link", { name: "Download export" });
    expect(download.getAttribute("download")).toBe("");
    download.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await fireEvent.click(download);
    expect(preview.mock.calls[1]?.[0]).toContain("&download=1");
    await waitFor(() => expect(page(dialog).label).toBe("Download ZIP"));
    expect(saved.textContent).toContain(`${ID}-r1.html`);
  });

  it("takes the form spacing from the UIfn scale", async () => {
    const dialog = await open(async () => SMALL);
    const status = within(dialog).getByTestId("export-form");
    expect(status.hasAttribute("style")).toBe(false);
    expect(exportSheetSource).toContain(".form { margin-top: var(--uifn-space-1, 0.25rem); }");
  });

  it("reads well for one screenshot, small images and none", () => {
    expect(formReason({ form: "file", screenshots: 1, imageBytes: 900 })).toContain("the images of its 1 screenshot take less than 0.1 MB");
    expect(formReason({ form: "file", screenshots: 0, imageBytes: 0 })).toBe("One file: the image library has none of its screenshots.");
    expect(formReason({ form: "bundle", screenshots: 2, imageBytes: 25_000_001 })).toContain("take just over 25 MB");
  });
});

it("asks the daemon for the form at the address given", async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify(LARGE)));
  const { signal } = new AbortController();
  expect(await createReviewClient(fetcher).exportForm!("/api/reviews/a/export?format=form", signal)).toEqual(LARGE);
  expect(fetcher).toHaveBeenCalledWith("/api/reviews/a/export?format=form", expect.objectContaining({ signal }));
});
