import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import { exportLibrary, pairKey } from "../../export/screenshots/model";
import { daemonLibrary, type LibraryDiff, type ScreenshotLibrary, type Shot } from "./library";
import Screenshots from "./Screenshots.svelte";

const turned = { width: 1400, height: 700, orientation: 6 };
const diff: LibraryDiff = {
  width: 1400, height: 700, beforeSize: turned, afterSize: turned,
  changedPixels: 0, totalPixels: 980_000, areas: [],
};
const lone: Shot = { id: "lone", label: "Lone", viewport: turned, before: null, after: "photo" };
const pair: Shot = { id: "pair", label: "Pair", viewport: turned, before: "earlier", after: "photo" };
const exported = (compared: boolean, recorded = turned) => exportLibrary({
  images: { earlier: "assets/earlier.webp", photo: "assets/photo.webp" },
  stored: { earlier: recorded, photo: recorded },
  diffs: compared ? { [pairKey("earlier", "photo")]: { diff, mask: "assets/mask.png" } } : {},
});

function show(library: ScreenshotLibrary, shots: Shot[], switcher: "strip" | "tabs" = "strip") {
  return render(Screenshots, {
    library, switcher, block: { type: "screenshots", id: "turned", title: "Photos", for: { items: ["item"] }, shots, mode: "side" },
  });
}

const dialog = () => within(screen.getByRole("dialog"));
const step = () => fireEvent.click(dialog().getByRole("button", { name: "Next picture" }));
const app = { ...daemonLibrary, file: async () => null };

async function loadLone(container: HTMLElement) {
  await tick();
  const image = container.querySelector('svg[aria-label="Lone, after"], img[alt="Lone, after"]')!;
  await fireEvent.load(image.querySelector("image") ?? image);
  return image;
}

afterEach(cleanup);

it("retries a rejected tab comparison on revisit and keeps the fallback until it recovers", async () => {
  let recover!: (value: LibraryDiff) => void;
  const lookup = vi.fn<ScreenshotLibrary["diff"]>()
    .mockRejectedValueOnce(new Error("Comparison request failed"))
    .mockImplementationOnce(() => new Promise((resolve) => { recover = resolve; }));
  show({ ...app, diff: lookup }, [pair, lone], "tabs");

  expect(await screen.findByText("Comparison unavailable")).toBeTruthy();
  expect(screen.getByAltText("Pair, before")).toBeTruthy();
  expect(lookup).toHaveBeenCalledTimes(1);
  await fireEvent.click(screen.getByRole("tab", { name: "Lone New" }));
  await fireEvent.click(screen.getByRole("tab", { name: "Pair" }));
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(screen.getByText("Comparison unavailable")).toBeTruthy();
  expect(screen.queryByText("Loading comparison…")).toBeNull();

  recover(diff);
  expect(await screen.findByRole("button", { name: "Mark changes" })).toBeTruthy();
  expect(screen.queryByText("Comparison unavailable")).toBeNull();
});

it("reuses a confirmed comparison miss when its tab is revisited", async () => {
  const lookup = vi.fn<ScreenshotLibrary["diff"]>().mockResolvedValue(null);
  show({ ...app, diff: lookup }, [pair, lone], "tabs");

  expect(await screen.findByText("Comparison unavailable")).toBeTruthy();
  await fireEvent.click(screen.getByRole("tab", { name: "Lone New" }));
  await fireEvent.click(screen.getByRole("tab", { name: "Pair" }));
  expect(screen.getByText("Comparison unavailable")).toBeTruthy();
  expect(lookup).toHaveBeenCalledTimes(1);
});

it("keeps a resized export upright at full size and scrolls at its carried dimensions", async () => {
  const { container } = show(exported(false, { width: 2000, height: 1000, orientation: 6 }), [lone]);
  const inline = await loadLone(container);
  expect(inline.getAttribute("viewBox")).toBe("0 0 1000 2000");
  await fireEvent.click(screen.getByRole("button", { name: "Full size" }));
  const full = dialog().getByRole("img", { name: "Lone, after" });
  expect(full.getAttribute("viewBox")).toBe("0 0 800 1600");
  expect(full.querySelector("g")!.getAttribute("transform")).toBe("matrix(0 1 -1 0 800 0)");
  expect(full.querySelector("image")!.getAttribute("href")).toBe(inline.querySelector("image")!.getAttribute("href"));
  await fireEvent.click(dialog().getByRole("button", { name: "Actual size" }));
  const stage = dialog().getByRole("region", { name: "Picture at its actual size" });
  expect(stage.style.getPropertyValue("--picture-width")).toBe("800px");
  expect(stage.style.getPropertyValue("--picture-height")).toBe("1600px");
});

it("keeps both sides of a compared export as stored, including when reached from a lone photo", async () => {
  const { container } = show(exported(true), [lone, pair]);
  await loadLone(container);
  await fireEvent.click(screen.getByRole("button", { name: "Full size" }));
  for (const side of ["before", "after"]) {
    await step();
    const full = await dialog().findByRole("img", { name: `Pair, ${side}` });
    expect(full.tagName).toBe("IMG");
    expect(full.classList.contains("as-stored")).toBe(true);
  }
  await fireEvent.click(dialog().getByRole("button", { name: "Close" }));
  await fireEvent.click(screen.getByRole("button", { name: /^Pair/ }));
  for (const side of ["before", "after"]) {
    const picture = await screen.findByRole("img", { name: `Pair, ${side}` });
    expect(picture.tagName).toBe("IMG");
    expect(picture.classList.contains("shot")).toBe(true);
  }
});

it("measures the same original file upright after stepping out of a comparison", async () => {
  const { container } = show({ ...app, diff: async () => diff }, [pair, lone]);
  const open = await screen.findByRole("button", { name: "Full size" });
  for (const image of container.querySelectorAll("img[hidden]")) await fireEvent.load(image);
  await fireEvent.click(open);
  const compared = dialog().getByRole("img", { name: "Pair, after" });
  expect(compared.classList.contains("as-stored")).toBe(true);
  await step();
  const upright = dialog().getByRole("img", { name: "Lone, after" });
  expect(compared.isConnected).toBe(false);
  Object.defineProperties(upright, { naturalWidth: { value: 700 }, naturalHeight: { value: 1400 } });
  await fireEvent.load(upright);
  expect(screen.getByRole("dialog").textContent).toContain("700×1400");
});

it.each(["app", "export"])("waits for an unchecked pair before drawing either uncompared side in the %s", async (source) => {
  let settle!: (value: LibraryDiff | null) => void;
  const lookup = vi.fn(() => new Promise<LibraryDiff | null>((resolve) => { settle = resolve; }));
  const { container } = show({ ...(source === "app" ? app : exported(false)), diff: lookup }, [lone, pair]);
  await loadLone(container);
  await fireEvent.click(screen.getByRole("button", { name: "Full size" }));
  await step();
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(dialog().queryByRole("img")).toBeNull();
  await step();
  expect(lookup).toHaveBeenCalledTimes(1);
  settle(null);
  for (const side of ["after", "before"]) {
    const full = await dialog().findByRole("img", { name: `Pair, ${side}` });
    if (source === "export") expect(full.getAttribute("viewBox")).toBe("0 0 700 1400");
    else expect(full.classList.contains("as-stored")).toBe(false);
    if (side === "after") await fireEvent.click(dialog().getByRole("button", { name: "Previous picture" }));
  }
  expect(lookup).toHaveBeenCalledTimes(1);
});
