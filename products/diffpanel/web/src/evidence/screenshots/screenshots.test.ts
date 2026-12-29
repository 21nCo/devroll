import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import type { ComponentProps } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import EvidenceList from "../EvidenceList.svelte";
import type { ScreenshotsEvidence } from "./compare/pair";
import type { Shot } from "./library";

const BEFORE = `sha256:${"a".repeat(64)}`;
const AFTER = `sha256:${"b".repeat(64)}`;
const MISSING = `sha256:${"c".repeat(64)}`;
const desktop: Shot = { id: "desktop", label: "Desktop", viewport: { width: 1440, height: 900 }, theme: "light", before: BEFORE, after: AFTER };
const phone: Shot = { id: "phone", label: "Phone", viewport: { width: 390, height: 844 }, theme: "dark", before: BEFORE, after: BEFORE };

function props(shots: Shot[], options: Partial<ScreenshotsEvidence> = {}): { evidence: ComponentProps<typeof EvidenceList>["evidence"] } {
  return {
    evidence: [
      { type: "link", label: "Source", url: "https://example.test" },
      { type: "screenshots", id: "checkout", title: "Checkout", caption: "Payment step", for: { items: ["item-1"] }, shots, ...options },
    ],
  };
}

function show(shots: Shot[], options: Partial<ScreenshotsEvidence> = {}) {
  return render(EvidenceList, props(shots, options));
}

function stubLibrary(storedDiff = false) {
  const fetch = vi.fn<(path: string) => Promise<Response>>(async (path) => {
    const { searchParams } = new URL(path, "https://example.test");
    const before = searchParams.get("before");
    const after = searchParams.get("after");
    if (!storedDiff && (before === MISSING || after === MISSING)) return new Response(null, { status: 404 });
    return Response.json({
      beforeSize: { width: 144, height: 80 }, afterSize: { width: 140, height: 90 },
      width: 144, height: 90, changedPixels: before === after ? 0 : 1296, totalPixels: 12960, areas: [],
    });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const pressed = (name: string | RegExp) => button(name).getAttribute("aria-pressed");

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("renders in the evidence list and switches viewport and theme with the filmstrip and scoped keys", async () => {
  const fetch = stubLibrary();
  show([desktop, phone]);
  const evidence = within(screen.getByRole("region", { name: "Evidence" }));
  const viewer = evidence.getByRole("region", { name: "Screenshots: Checkout" });
  expect(evidence.getByRole("link", { name: "Source" })).toBeTruthy();
  expect(within(viewer).getByText("Payment step")).toBeTruthy();
  expect(await screen.findByText("10% of pixels changed · 0 areas")).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(screen.getByAltText("Desktop, before").getAttribute("src")).toBe(`/api/assets/${encodeURIComponent(BEFORE)}`);

  const light = button(/Desktop.*1440×900 · light/);
  const dark = button(/Phone.*390×844 · dark/);
  expect(light.getAttribute("aria-pressed")).toBe("true");
  await fireEvent.click(dark);
  expect(dark.getAttribute("aria-pressed")).toBe("true");
  expect(await screen.findByText("No visible change")).toBeTruthy();
  expect(button("Mark changes").disabled).toBe(true);

  await fireEvent.keyDown(screen.getByRole("link", { name: "Source" }), { key: "[" });
  expect(dark.getAttribute("aria-pressed")).toBe("true");
  await fireEvent.keyDown(dark, { key: "[" });
  expect(light.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(light);
  await fireEvent.keyDown(light, { key: "[" });
  expect(dark.getAttribute("aria-pressed")).toBe("true");
  await fireEvent.keyDown(dark, { key: "]" });
  expect(light.getAttribute("aria-pressed")).toBe("true");
});

it("shows the missing ref and how to add it, the new screen, and the removed screen", async () => {
  stubLibrary();
  show([
    { ...desktop, before: MISSING },
    { ...phone, label: "New", before: null },
    { ...desktop, id: "removed", label: "Removed", after: null },
  ]);
  await fireEvent.error(await screen.findByAltText("Desktop, before"));
  expect(screen.getByText("The before image is missing from the library")).toBeTruthy();
  expect(screen.getByText(MISSING)).toBeTruthy();
  expect(screen.getByText("diffpanel assets add <file>")).toBeTruthy();
  expect(screen.getByAltText("Desktop, after")).toBeTruthy();

  await fireEvent.click(button(/^New.*390×844/));
  expect(screen.getByText("New screen")).toBeTruthy();
  expect(screen.getByAltText("New, after")).toBeTruthy();
  await fireEvent.click(button(/^Removed.*1440×900/));
  expect(screen.getByText("Screen removed")).toBeTruthy();
  expect(screen.getByAltText("Removed, before")).toBeTruthy();
});

it("remembers a picked mode across reviews and honors a block's explicit default", async () => {
  stubLibrary();
  const first = show([desktop, phone]);
  await fireEvent.click(await screen.findByRole("button", { name: "Onion skin" }));
  await fireEvent.click(button(/Phone.*390×844/));
  expect((await screen.findByRole("button", { name: "Onion skin" })).getAttribute("aria-pressed")).toBe("true");
  first.unmount();

  const second = show([desktop], { mode: "slider" });
  expect((await screen.findByRole("button", { name: "Slider" })).getAttribute("aria-pressed")).toBe("true");
  second.unmount();

  show([desktop]);
  expect((await screen.findByRole("button", { name: "Onion skin" })).getAttribute("aria-pressed")).toBe("true");
});

it("keeps the selected view, comparison and focus when a review snapshot is replaced", async () => {
  const fetch = stubLibrary();
  const changedPhone = { ...phone, before: AFTER, after: BEFORE };
  const { rerender } = show([desktop, changedPhone], { mode: "slider" });
  await screen.findByRole("button", { name: "Slider" });
  const selected = button(/Phone.*390×844/);
  await fireEvent.click(selected);
  await screen.findByAltText("Phone, before");
  await fireEvent.click(button("Onion skin"));
  await fireEvent.click(button("Mark changes"));
  selected.focus();

  for (const shots of [[desktop, changedPhone], [changedPhone, desktop]]) {
    await rerender(structuredClone(props(shots, { mode: "slider" })));
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(button("Onion skin").getAttribute("aria-pressed")).toBe("true");
    expect(button("Mark changes").getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(selected);
    expect(screen.queryByText("Loading comparison…")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  }
});

it("shows the missing ref even when the stored diff succeeds and the mode hides that source", async () => {
  stubLibrary(true);
  const { container } = show([{ ...desktop, before: MISSING }], { mode: "diff" });
  expect(await screen.findByText("10% of pixels changed · 0 areas")).toBeTruthy();
  const source = container.querySelector<HTMLImageElement>(`img[hidden][src="/api/assets/${encodeURIComponent(MISSING)}"]`);
  expect(source).toBeTruthy();
  await fireEvent.error(source!);
  expect(screen.getByText("The before image is missing from the library")).toBeTruthy();
  expect(screen.getByText(MISSING)).toBeTruthy();
  expect(screen.getByText("diffpanel assets add <file>")).toBeTruthy();
  expect(screen.queryByText("10% of pixels changed · 0 areas")).toBeNull();
  expect(screen.getByAltText("Desktop, after")).toBeTruthy();
});

it("accepts AltGr and macOS Option brackets while preserving command shortcuts", async () => {
  stubLibrary();
  show([desktop, phone]);
  const light = button(/Desktop.*1440×900/);
  const dark = button(/Phone.*390×844/);
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { altKey: true, ctrlKey: true }]) {
    expect(await fireEvent.keyDown(light, { key: "]", ...modifiers })).toBe(true);
    expect(light.getAttribute("aria-pressed")).toBe("true");
  }
  await fireEvent.keyDown(light, { key: "]", altKey: true, ctrlKey: true, modifierAltGraph: true });
  expect(dark.getAttribute("aria-pressed")).toBe("true");

  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  try {
    await fireEvent.keyDown(dark, { key: "[", altKey: true });
    expect(light.getAttribute("aria-pressed")).toBe("true");
  } finally {
    platform.mockRestore();
  }
});

it("keeps viewer choices when a link is inserted before a screenshot block", async () => {
  stubLibrary();
  const shots = [desktop, { ...phone, after: AFTER }];
  const options = { mode: "slider" } as const;
  const { rerender } = show(shots, options);
  await fireEvent.click(button(/Phone.*390×844/));
  await fireEvent.click(await screen.findByRole("button", { name: "Onion skin" }));
  await fireEvent.click(button("Mark changes"));

  await rerender({ evidence: [
    { type: "link", label: "New source", url: "https://example.test/new" },
    ...structuredClone(props(shots, options).evidence),
  ] });
  expect(screen.getByRole("link", { name: "New source" })).toBeTruthy();
  expect(pressed(/Phone.*390×844/)).toBe("true");
  expect(pressed("Onion skin")).toBe("true");
  expect(pressed("Mark changes")).toBe("true");
});

it("keeps the initial shot by ID and adopts a new first shot if it disappears", async () => {
  stubLibrary();
  const tablet = { ...phone, id: "tablet", label: "Tablet" };
  const { rerender } = show([desktop, phone, tablet]);
  await rerender(structuredClone(props([phone, desktop, tablet])));
  expect(pressed(/Desktop.*1440×900/)).toBe("true");
  await rerender(structuredClone(props([tablet, phone])));
  expect(pressed(/Tablet.*390×844/)).toBe("true");
  await rerender(structuredClone(props([desktop, phone, tablet])));
  expect(pressed(/Tablet.*390×844/)).toBe("true");
});

it("restores a newly available source without changing the selected view or mode", async () => {
  const fetch = stubLibrary(true);
  const shots = [desktop, { ...phone, before: MISSING, after: AFTER }];
  const { container, rerender } = show(shots, { mode: "slider" });
  await fireEvent.click(button(/Phone.*390×844/));
  await fireEvent.click(await screen.findByRole("button", { name: "Onion skin" }));
  const source = () => container.querySelector<HTMLImageElement>(`img[hidden][src="/api/assets/${encodeURIComponent(MISSING)}"]`);
  await fireEvent.error(source()!);
  expect(screen.getByText("The before image is missing from the library")).toBeTruthy();

  await rerender(structuredClone(props(shots, { mode: "slider" })));
  const retry = source();
  expect(retry).toBeTruthy();
  await fireEvent.load(retry!);
  expect(screen.queryByText("The before image is missing from the library")).toBeNull();
  expect(screen.getByAltText("Phone, before")).toBeTruthy();
  expect(pressed(/Phone.*390×844/)).toBe("true");
  expect(pressed("Onion skin")).toBe("true");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("shows a previously loaded comparison immediately on a return visit", async () => {
  const fetch = stubLibrary();
  show([desktop, { ...phone, before: AFTER, after: BEFORE }]);
  await screen.findByAltText("Desktop, before");
  const strip = screen.getByRole("group", { name: "Viewports and themes" });
  await fireEvent.click(button(/Phone.*390×844/));
  await screen.findByAltText("Phone, before");
  await fireEvent.click(button(/Desktop.*1440×900/));
  expect(screen.getByAltText("Desktop, before")).toBeTruthy();
  expect(screen.queryByText("Loading comparison…")).toBeNull();
  expect(screen.getByRole("group", { name: "Viewports and themes" })).toBe(strip);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps viewer choices with the original block when a different block with the same ID comes first", async () => {
  stubLibrary();
  const shots = [desktop, { ...phone, after: AFTER }];
  const options = { mode: "slider" } as const;
  const { rerender } = show(shots, options);
  const checkout = screen.getByRole("region", { name: "Screenshots: Checkout" });
  await fireEvent.click(button(/Phone.*390×844/));
  await fireEvent.click(await screen.findByRole("button", { name: "Onion skin" }));
  await fireEvent.click(button("Mark changes"));

  const [, payment] = props([desktop, phone], { ...options, title: "Payment" }).evidence;
  const snapshot = structuredClone(props(shots, options));
  await rerender({ evidence: [payment!, ...snapshot.evidence] });
  const inserted = within(screen.getByRole("region", { name: "Screenshots: Payment" }));
  expect(inserted.getByRole("button", { name: /Desktop.*1440×900/ }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("region", { name: "Screenshots: Checkout" })).toBe(checkout);
  expect(within(checkout).getByRole("button", { name: /Phone.*390×844/ }).getAttribute("aria-pressed")).toBe("true");
  expect(within(checkout).getByRole("button", { name: "Onion skin" }).getAttribute("aria-pressed")).toBe("true");
  expect(within(checkout).getByRole("button", { name: "Mark changes" }).getAttribute("aria-pressed")).toBe("true");

  await rerender(snapshot);
  expect(screen.getByRole("region", { name: "Screenshots: Checkout" })).toBe(checkout);
});

it("retries an unavailable comparison after an in-place review refresh", async () => {
  const fetch = stubLibrary();
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const { rerender } = show([desktop]);
  expect(await screen.findByText("Comparison unavailable")).toBeTruthy();

  const { evidence } = structuredClone(props([desktop]));
  await rerender({ evidence: [{ type: "link", label: "New source", url: "https://example.test/new" }, ...evidence] });
  expect(await screen.findByRole("button", { name: "Mark changes" })).toBeTruthy();
  expect(screen.queryByText("Comparison unavailable")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("compares an unopened tab again when its failed source recovers", async () => {
  const fetch = stubLibrary();
  const shots = [desktop, { ...phone, before: MISSING, after: AFTER }];
  const snapshot = { ...props(shots), switcher: "tabs" as const };
  const { container, rerender } = render(EvidenceList, snapshot);
  const sources = () => [...container.querySelectorAll<HTMLImageElement>(`img[hidden][src="/api/assets/${encodeURIComponent(MISSING)}"]`)];
  await screen.findByRole("button", { name: "Mark changes" });
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining(encodeURIComponent(MISSING)), expect.anything());
  const [failed] = sources();
  await fireEvent.error(failed!);
  expect(screen.getByRole("tab", { name: "Phone Missing" })).toBeTruthy();

  // The same ref is available in the next snapshot; the open desktop pair is still cached.
  fetch.mockResolvedValue(Response.json({
    beforeSize: { width: 144, height: 80 }, afterSize: { width: 140, height: 90 },
    width: 144, height: 90, changedPixels: 1296, totalPixels: 12960, areas: [],
  }));
  await rerender(structuredClone(snapshot));
  const retry = sources().find((img) => img !== failed);
  expect(retry).toBeTruthy();
  await fireEvent.load(retry!);
  expect(await screen.findByRole("tab", { name: "Phone Changed" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Desktop Changed" }).getAttribute("aria-selected")).toBe("true");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("distinguishes same-ID blocks with the same images but different display settings", async () => {
  stubLibrary();
  const shots = [desktop, { ...phone, after: AFTER }];
  const options = { mode: "slider" } as const;
  const { rerender } = show(shots, options);
  const original = screen.getByRole("region", { name: "Screenshots: Checkout" });
  await fireEvent.click(button(/Phone.*390×844/));
  await fireEvent.click(await screen.findByRole("button", { name: "Onion skin" }));
  await fireEvent.click(button("Mark changes"));

  const insertedShots = [desktop, { ...shots[1]!, label: "Compact", viewport: { width: 320, height: 720 } }];
  const [, inserted] = props(insertedShots, { mode: "toggle" }).evidence;
  await rerender({ evidence: [inserted!, ...structuredClone(props(shots, options).evidence)] });

  const [first, second] = screen.getAllByRole("region", { name: "Screenshots: Checkout" });
  expect(second).toBe(original);
  const fresh = within(first!);
  expect((await fresh.findByRole("button", { name: "Toggle" })).getAttribute("aria-pressed")).toBe("true");
  expect(fresh.getByRole("button", { name: /Desktop.*1440×900/ }).getAttribute("aria-pressed")).toBe("true");
  expect(within(original).getByRole("button", { name: /Phone.*390×844/ }).getAttribute("aria-pressed")).toBe("true");
  expect(within(original).getByRole("button", { name: "Onion skin" }).getAttribute("aria-pressed")).toBe("true");
  expect(within(original).getByRole("button", { name: "Mark changes" }).getAttribute("aria-pressed")).toBe("true");
});

it("preserves the one edited same-ID viewer after matching the unchanged viewer", async () => {
  stubLibrary();
  const [, checkout] = props([desktop, phone], { mode: "slider" }).evidence;
  const paymentShots = [desktop, { ...phone, before: AFTER }];
  const [, payment] = props(paymentShots, { title: "Payment", mode: "slider" }).evidence;
  const { rerender } = render(EvidenceList, { evidence: [checkout!, payment!] });
  const original = screen.getByRole("region", { name: "Screenshots: Payment" });
  const viewer = within(original);
  await fireEvent.click(viewer.getByRole("button", { name: /Phone.*390×844/ }));
  await fireEvent.click(await viewer.findByRole("button", { name: "Onion skin" }));
  await fireEvent.click(viewer.getByRole("button", { name: "Mark changes" }));

  const [, edited] = props(paymentShots, { title: "Payment", mode: "slider", caption: "Updated payment step" }).evidence;
  await rerender({ evidence: structuredClone([edited!, checkout!]) });
  expect(screen.getByRole("region", { name: "Screenshots: Payment" })).toBe(original);
  expect(viewer.getByText("Updated payment step")).toBeTruthy();
  expect(viewer.getByRole("button", { name: /Phone.*390×844/ }).getAttribute("aria-pressed")).toBe("true");
  expect(viewer.getByRole("button", { name: "Onion skin" }).getAttribute("aria-pressed")).toBe("true");
  expect(viewer.getByRole("button", { name: "Mark changes" }).getAttribute("aria-pressed")).toBe("true");
});

it("loads the newly selected tab immediately without restarting an in-flight tab comparison", async () => {
  const fetch = stubLibrary();
  const readDiff = fetch.getMockImplementation()!;
  let releasePhone!: () => void;
  const phoneReady = new Promise<void>((resolve) => { releasePhone = resolve; });
  fetch.mockImplementation(async (path) => {
    const { searchParams } = new URL(path, "https://example.test");
    if (searchParams.get("before") === BEFORE && searchParams.get("after") === BEFORE) await phoneReady;
    return readDiff(path);
  });
  const tablet = { ...desktop, id: "tablet", label: "Tablet", before: AFTER };
  render(EvidenceList, { ...props([desktop, phone, tablet]), switcher: "tabs" });
  await screen.findByRole("tab", { name: "Desktop Changed" });
  expect(fetch).toHaveBeenCalledTimes(2);
  await fireEvent.click(screen.getByRole("tab", { name: "Tablet" }));
  expect((await screen.findByRole("tab", { name: "Tablet Same" })).getAttribute("aria-selected")).toBe("true");
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(screen.getByRole("tab", { name: "Phone" })).toBeTruthy();

  releasePhone();
  expect(await screen.findByRole("tab", { name: "Phone Same" })).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("keeps viewer choices in place when an edit makes two same-ID blocks identical", async () => {
  stubLibrary();
  const shots = [desktop, { ...phone, after: AFTER }];
  const [, checkout] = props(shots, { mode: "slider" }).evidence;
  const [, payment] = props(shots, { mode: "slider", title: "Payment" }).evidence;
  const { rerender } = render(EvidenceList, { evidence: [checkout!, payment!] });
  const originalPayment = screen.getByRole("region", { name: "Screenshots: Payment" });
  const paymentViewer = within(originalPayment);
  await fireEvent.click(paymentViewer.getByRole("button", { name: /Phone.*390×844/ }));
  await fireEvent.click(await paymentViewer.findByRole("button", { name: "Onion skin" }));
  await fireEvent.click(paymentViewer.getByRole("button", { name: "Mark changes" }));

  await rerender({ evidence: structuredClone([payment!, payment!]) });

  const [edited, unchanged] = screen.getAllByRole("region", { name: "Screenshots: Payment" });
  expect(unchanged).toBe(originalPayment);
  expect(within(edited!).getByRole("button", { name: /Desktop.*1440×900/ }).getAttribute("aria-pressed")).toBe("true");
  expect(paymentViewer.getByRole("button", { name: /Phone.*390×844/ }).getAttribute("aria-pressed")).toBe("true");
  expect(paymentViewer.getByRole("button", { name: "Onion skin" }).getAttribute("aria-pressed")).toBe("true");
  expect(paymentViewer.getByRole("button", { name: "Mark changes" }).getAttribute("aria-pressed")).toBe("true");
});

it("keeps the before image when the missing after image fails in both the probe and the filmstrip", async () => {
  stubLibrary(true);
  const { container } = show([{ ...desktop, after: MISSING }, phone], { mode: "toggle" });
  await screen.findByRole("button", { name: "Toggle" });
  const missingSrc = `/api/assets/${encodeURIComponent(MISSING)}`;
  const source = container.querySelector<HTMLImageElement>(`img[hidden][src="${missingSrc}"]`);
  const thumbnail = button(/^Desktop/).querySelector("img");
  expect(source).toBeTruthy();
  expect(thumbnail?.getAttribute("src")).toBe(missingSrc);

  // The checks for the same broken file can both fail before the thumbnail changes to Before.
  source!.dispatchEvent(new Event("error"));
  await fireEvent.error(thumbnail!);

  expect(screen.getByText("The after image is missing from the library")).toBeTruthy();
  expect(screen.queryByText("The before image is missing from the library")).toBeNull();
  expect(screen.getByAltText("Desktop, before")).toBeTruthy();
  expect(button(/^Desktop/).querySelector("img")?.getAttribute("src")).toBe(`/api/assets/${encodeURIComponent(BEFORE)}`);
});

it("keeps viewer choices in place when an edit leaves fewer copies of a repeated same-ID block", async () => {
  stubLibrary();
  const shots = [desktop, { ...phone, after: AFTER }];
  const [, checkout] = props(shots, { mode: "slider" }).evidence;
  const [, payment] = props(shots, { mode: "slider", title: "Payment" }).evidence;
  const { rerender } = render(EvidenceList, { evidence: structuredClone([checkout!, checkout!, payment!]) });
  const viewers = screen.getAllByRole("region", { name: /^Screenshots: / });
  const [first, second] = viewers.map((viewer) => within(viewer));
  await fireEvent.click(await first!.findByRole("button", { name: "Toggle" }));
  await fireEvent.click(second!.getByRole("button", { name: /Phone.*390×844/ }));
  await fireEvent.click(await second!.findByRole("button", { name: "Onion skin" }));
  await fireEvent.click(second!.getByRole("button", { name: "Mark changes" }));

  await rerender({ evidence: structuredClone([payment!, checkout!, payment!]) });

  const updated = screen.getAllByRole("region", { name: /^Screenshots: / });
  expect(updated.map((viewer) => viewer.getAttribute("aria-label"))).toEqual(["Screenshots: Payment", "Screenshots: Checkout", "Screenshots: Payment"]);
  updated.forEach((viewer, index) => expect(viewer).toBe(viewers[index]));
  expect(first!.getByRole("button", { name: /Desktop.*1440×900/ }).getAttribute("aria-pressed")).toBe("true");
  expect(first!.getByRole("button", { name: "Toggle" }).getAttribute("aria-pressed")).toBe("true");
  expect(second!.getByRole("button", { name: /Phone.*390×844/ }).getAttribute("aria-pressed")).toBe("true");
  expect(second!.getByRole("button", { name: "Onion skin" }).getAttribute("aria-pressed")).toBe("true");
  expect(second!.getByRole("button", { name: "Mark changes" }).getAttribute("aria-pressed")).toBe("true");
});
