import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompareMode } from "./compare/pair";
import { fileDetails, type LibraryDiff, type ScreenshotLibrary, type Shot } from "./library";
import Screenshots from "./Screenshots.svelte";

// Synthetic pictures only: the repository is public.
const ref = (digit: string) => `sha256:${digit.repeat(64)}`;
const [BEFORE, AFTER, GONE] = [ref("a"), ref("b"), ref("c")];
const desktop: Shot = { id: "desktop", label: "Desktop", viewport: { width: 1440, height: 900 }, before: BEFORE, after: AFTER };
const phone: Shot = { id: "phone", label: "Phone", viewport: { width: 390, height: 844 }, before: AFTER, after: BEFORE };
const diff: LibraryDiff = {
  beforeSize: { width: 1440, height: 900 }, afterSize: { width: 1440, height: 960 }, width: 1440, height: 960,
  changedPixels: 1000, totalPixels: 10_000, areas: [],
};

const file = vi.fn<ScreenshotLibrary["file"]>();
const library: ScreenshotLibrary = {
  image: (of) => `/image/${of.at(-1)}`, mask: () => "/mask", retry: "reload the review", file,
  diff: async (before, after) => (before === GONE || after === GONE ? null : diff),
};

function show(shots: Shot[], options: { mode?: CompareMode; switcher?: "strip" | "tabs" } = {}) {
  const { mode, switcher } = options;
  return render(Screenshots, { library, switcher, block: { type: "screenshots", id: "one", title: "Sample", for: { items: ["item"] }, shots, mode } });
}

const fullSize = () => screen.findByRole("button", { name: "Full size" });
const dialog = () => screen.getByRole("dialog");
const picture = () => within(dialog()).getByRole("img").getAttribute("alt");
const closed = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

/** Presses a button as the keyboard does: a browser turns Enter on a button into a click. */
async function enter(button: HTMLElement) {
  button.focus();
  expect(document.activeElement).toBe(button);
  if (await fireEvent.keyDown(button, { key: "Enter" })) await fireEvent.click(button);
}

beforeEach(() => { file.mockResolvedValue({ type: "image/png", bytes: 153_400 }); });
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

describe.each<[CompareMode, string]>([
  ["side", "Desktop, after"], ["slider", "Desktop, after"], ["toggle", "Desktop, before"], ["onion", "Desktop, after"], ["diff", "Desktop, after"],
])("in the mode %s", (mode, shown) => {
  it("opens with the button and with Enter, closes with Escape and with a button, and gives the focus back", async () => {
    show([desktop], { mode });
    const button = await fullSize();
    await enter(button);
    expect(picture()).toBe(shown);
    expect(dialog().contains(document.activeElement)).toBe(true);
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await closed();
    expect(document.activeElement).toBe(button);

    await enter(button);
    await fireEvent.click(within(dialog()).getByRole("button", { name: "Close" }));
    await closed();
    expect(document.activeElement).toBe(button);
  });
});

it.each<[CompareMode, string[]]>([
  ["side", ["Desktop, before", "Desktop, after"]], ["diff", ["Desktop, after, with the changes highlighted"]],
])("opens a picture on a click in the mode %s", async (mode, names) => {
  show([desktop], { mode });
  for (const name of names) {
    const open = await screen.findByRole("button", { name: `Open ${name}, at full size` });
    await enter(open);
    expect(picture()).toBe(name.replace(", with the changes highlighted", ""));
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await closed();
    expect(document.activeElement).toBe(open);
  }
});

it.each<CompareMode>(["slider", "toggle", "onion"])("leaves a click and a drag on the pictures alone in the mode %s", async (mode) => {
  const { container } = show([desktop], { mode });
  await fullSize();
  expect(screen.queryByRole("button", { name: /at full size/ })).toBeNull();
  for (const target of container.querySelectorAll(".stack img, .stack input")) await fireEvent.click(target);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("opens the image that Toggle shows", async () => {
  show([desktop], { mode: "toggle" });
  await fireEvent.click(await screen.findByRole("button", { name: "After" }));
  await fireEvent.click(await fullSize());
  expect(picture()).toBe("Desktop, after");
});

it.each([
  ["a new", { ...desktop, before: null }, "Desktop, after"], ["a removed", { ...desktop, after: null }, "Desktop, before"],
])("opens the picture of %s screen, by a click and by the button", async (_name, shot, name) => {
  show([shot]);
  for (const button of [`Open ${name}, at full size`, "Full size"]) {
    await fireEvent.click(await screen.findByRole("button", { name: button }));
    expect(picture()).toBe(name);
    expect(within(dialog()).queryByRole("button", { name: "Next picture" })).toBeNull();
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await closed();
  }
});

it("opens nothing for a missing picture, and still opens the other one", async () => {
  show([{ ...desktop, before: GONE }]);
  await fireEvent.error(await screen.findByAltText("Desktop, before"));
  expect(screen.getByText("The before image is missing from the library")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Open Desktop, before/ })).toBeNull();
  await fireEvent.click(await fullSize());
  expect(picture()).toBe("Desktop, after");
  await fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
  expect(picture()).toBe("Desktop, after");
  await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await closed();

  await fireEvent.error(screen.getByAltText("Desktop, after"));
  expect(screen.queryByRole("button", { name: "Full size" })).toBeNull();
});

it("steps through every picture of the block, and skips one that turns out to be missing", async () => {
  show([desktop, { ...phone, before: GONE }], { mode: "side" });
  await fireEvent.click(await screen.findByRole("button", { name: "Open Desktop, before, at full size" }));
  expect(dialog().getAttribute("aria-label")).toBe("Screenshot: Before · Desktop");
  expect(dialog().textContent).toContain("1 of 4");
  expect(dialog().textContent).toContain("1440×900");
  await fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
  expect(picture()).toBe("Desktop, after");
  expect(dialog().textContent).toContain("1440×960");
  await fireEvent.click(within(dialog()).getByRole("button", { name: "Next picture" }));
  await fireEvent.error(within(dialog()).getByAltText("Phone, before"));
  expect(picture()).toBe("Phone, after");
  expect(dialog().textContent).toContain("3 of 3");
  await fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
  expect(picture()).toBe("Desktop, before");
  await fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
  expect(picture()).toBe("Phone, after");
});

it("closes when the opened picture does not load, and puts the focus on the button that is left", async () => {
  show([desktop], { mode: "side" });
  await fireEvent.click(await screen.findByRole("button", { name: "Open Desktop, before, at full size" }));
  await fireEvent.error(within(dialog()).getByRole("img"));
  await closed();
  expect(screen.getByText("The before image is missing from the library")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Full size" })));
});

it("keeps Tab inside the sheet and the page behind it inert", async () => {
  const { container } = show([desktop], { mode: "side" });
  await fireEvent.click(await fullSize());
  expect(container.inert).toBe(true);
  const buttons = within(dialog()).getAllByRole("button");
  expect(document.activeElement).toBe(buttons[0]);
  await fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(buttons.at(-1));
  await fireEvent.keyDown(document.activeElement!, { key: "Tab" });
  expect(document.activeElement).toBe(buttons[0]);
  await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await closed();
  expect(container.inert).toBe(false);
});

it("keeps Escape from what listens behind the sheet", async () => {
  const behind = vi.fn();
  window.addEventListener("keydown", behind);
  try {
    show([desktop], { mode: "side" });
    await fireEvent.click(await fullSize());
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await closed();
    expect(behind).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", behind);
  }
});

describe("the file", () => {
  it("names the picture at once, and its type and size when it has loaded", async () => {
    const { container } = show([desktop], { mode: "side" });
    await fullSize();
    const line = () => container.querySelector("[data-file]")!;
    expect(line().textContent).toBe("sha256:bbbbbbbbbbbb");
    expect(line().getAttribute("title")).toBe(AFTER);
    expect(file).not.toHaveBeenCalled();
    await fireEvent.load(container.querySelector('img[hidden][src="/image/b"]')!);
    await waitFor(() => expect(line().textContent).toBe("PNG · 153 KB · sha256:bbbbbbbbbbbb"));
    expect(file.mock.calls).toEqual([[AFTER]]);
  });

  it("keeps the reference when the size cannot be read", async () => {
    file.mockRejectedValue(new Error("offline"));
    const { container } = show([{ ...desktop, before: null }]);
    await fireEvent.load(await screen.findByAltText("Desktop, after"));
    await waitFor(() => expect(file).toHaveBeenCalledTimes(1));
    expect(container.querySelector("[data-file]")!.textContent).toBe("sha256:bbbbbbbbbbbb");
  });

  it("writes sizes in KB, and in MB from one on", () => {
    const size = (bytes?: number) => fileDetails(BEFORE, { type: "image/webp", bytes }).replace(" · sha256:aaaaaaaaaaaa", "");
    expect([undefined, 12, 153_400, 999_499, 999_500, 2_340_000].map(size))
      .toEqual(["WEBP", "WEBP · 1 KB", "WEBP · 153 KB", "WEBP · 999 KB", "WEBP · 1.0 MB", "WEBP · 2.3 MB"]);
  });
});

it("limits the image height with tabs, and not with a filmstrip unless it is asked to", async () => {
  const block = { type: "screenshots" as const, id: "one", title: "Sample", for: { items: ["item"] }, shots: [desktop, { ...phone, after: null }] };
  for (const [options, capped] of [[{ switcher: "tabs" }, true], [{ switcher: "strip" }, false], [{ switcher: "strip", capped: true }, true]] as const) {
    const { container, unmount } = render(Screenshots, { library, block, ...options });
    await fullSize();
    expect(container.querySelector(".shown")!.classList.contains("capped")).toBe(capped);
    unmount();
  }
});
