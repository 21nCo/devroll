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
  const changedPhone = { ...phone, after: AFTER };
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
