import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompareMode } from "./compare/pair";
import { daemonLibrary, fileDetails, type ImageFile, type LibraryDiff, type ScreenshotLibrary, type Shot } from "./library";
import fullSizeSource from "./FullSize.svelte?raw";
import Screenshots from "./Screenshots.svelte";
import sideSource from "./ScreenshotSide.svelte?raw";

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

/** The Full size button, once the images the viewer shows have loaded. */
async function fullSize() {
  const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Full size" });
  for (const image of document.querySelectorAll('[data-evidence="screenshots"] img')) await fireEvent.load(image);
  return button;
}
/** Opens a picture by a click on it. */
async function clickPicture(name: string) {
  await fullSize();
  await fireEvent.click(screen.getByRole("button", { name: `Open ${name}, at full size` }));
}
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
  ["side", ["Desktop, before", "Desktop, after"]], ["toggle", ["Desktop, before"]], ["diff", ["Desktop, after, with the changes highlighted"]],
])("opens a picture on a click in the mode %s", async (mode, names) => {
  show([desktop], { mode });
  await fullSize();
  for (const name of names) {
    const open = await screen.findByRole("button", { name: `Open ${name}, at full size` });
    await enter(open);
    expect(picture()).toBe(name.replace(", with the changes highlighted", ""));
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await closed();
    expect(document.activeElement).toBe(open);
  }
});

it.each<CompareMode>(["slider", "onion"])("leaves a click and a drag on the pictures alone in the mode %s", async (mode) => {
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
  await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await closed();
  expect(screen.queryByRole("button", { name: /^Open Desktop, before/ })).toBeNull();
  await clickPicture("Desktop, after");
  expect(picture()).toBe("Desktop, after");
});

it.each([
  ["a new", { ...desktop, before: null }, "Desktop, after"], ["a removed", { ...desktop, after: null }, "Desktop, before"],
])("opens the picture of %s screen, by a click and by the button", async (_name, shot, name) => {
  show([shot]);
  await fullSize();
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
  await clickPicture("Desktop, before");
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

describe("an image that was stepped away from while it loaded", () => {
  /** Steps from a picture that still loads to the next one, and returns the image element that is gone. */
  async function stepAway() {
    show([{ ...desktop, before: null }, { ...phone, before: GONE, after: null }, { ...phone, id: "wide", label: "Wide", before: null }]);
    await clickPicture("Desktop, after");
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(picture()).toBe("Phone, before");
    const left = within(dialog()).getByRole("img");
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(picture()).toBe("Wide, after");
    expect(left.isConnected).toBe(false);
    return left;
  }
  const measured = (image: HTMLElement, width: number, height: number) => {
    Object.defineProperties(image, { naturalWidth: { value: width }, naturalHeight: { value: height } });
    return fireEvent.load(image);
  };

  it("leaves the picture on show alone when it fails", async () => {
    await fireEvent.error(await stepAway());
    expect(picture()).toBe("Wide, after");
    expect(dialog().textContent).toContain("3 of 3");
  });

  it("leaves the size of the picture on show alone when it loads", async () => {
    const left = await stepAway();
    await measured(left, 300, 200);
    expect(dialog().textContent).not.toContain("300×200");
    await measured(within(dialog()).getByRole("img"), 500, 400);
    await measured(left, 300, 200);
    expect(dialog().textContent).toContain("500×400");
  });
});

it("closes when the opened picture does not load, and puts the focus on the button that is left", async () => {
  show([desktop], { mode: "side" });
  await clickPicture("Desktop, before");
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
  expect(document.activeElement).toBe(within(dialog()).getByRole("button", { name: "Close" }));
  buttons[0]!.focus();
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

it("gives the focus back to the picture that was clicked, also in a browser that does not focus a clicked button", async () => {
  show([desktop], { mode: "side" });
  const link = document.body.appendChild(document.createElement("button"));
  try {
    link.focus();
    await clickPicture("Desktop, before");
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await closed();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open Desktop, before, at full size" })));
  } finally {
    link.remove();
  }
});

it("opens nothing before the image has loaded, and keeps the focus in the viewer when it turns out to be missing", async () => {
  const { container } = show([desktop], { mode: "side" });
  const open = await screen.findByRole("button", { name: "Open Desktop, after, at full size" });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Full size" }).disabled).toBe(true);
  expect((open as HTMLButtonElement).disabled).toBe(true);
  await fireEvent.click(open);
  expect(screen.queryByRole("dialog")).toBeNull();
  await fullSize();
  open.focus();
  expect(document.activeElement).toBe(open);
  await fireEvent.error(container.querySelector('img[hidden][src="/image/b"]')!);
  expect(open.isConnected).toBe(false);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Full size" })));
});

it.each<[CompareMode, string]>([["side", "Desktop, before"], ["toggle", "Desktop, before"], ["diff", "Desktop, after, with the changes highlighted"]])(
  "makes a picture a button to press once it has loaded in the mode %s", async (mode, name) => {
    const { container } = show([desktop], { mode });
    const open = await screen.findByRole<HTMLButtonElement>("button", { name: `Open ${name}, at full size` });
    const [own, other] = mode === "diff" ? ["b", "a"] : ["a", "b"];
    await fireEvent.load(container.querySelector(`img[hidden][src="/image/${other}"]`)!);
    expect(open.disabled).toBe(true);
    await fireEvent.load(container.querySelector(`img[hidden][src="/image/${own}"]`)!);
    expect(open.disabled).toBe(false);
  });

it("makes a picture that stands alone a button to press once it has loaded", async () => {
  show([{ ...desktop, before: null }]);
  const open = await screen.findByRole<HTMLButtonElement>("button", { name: "Open Desktop, after, at full size" });
  expect(open.disabled).toBe(true);
  await fireEvent.load(screen.getByAltText("Desktop, after"));
  expect(open.disabled).toBe(false);
});

it("puts the focus on the viewer when no picture is left to open", async () => {
  show([{ ...desktop, before: null }]);
  await clickPicture("Desktop, after");
  await fireEvent.error(within(dialog()).getByRole("img"));
  await closed();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("region", { name: "Screenshots: Sample" })));
});

it.each([
  ["another image element finds its file missing", async (view: ReturnType<typeof show>) => {
    await fireEvent.error(view.container.querySelector('img[hidden][src="/image/a"]')!);
  }, "Full size"],
  ["a refresh takes its shot away", async (view: ReturnType<typeof show>) => {
    await view.rerender({ block: { type: "screenshots", id: "one", title: "Sample", for: { items: ["item"] }, shots: [{ ...phone, before: null }], mode: "side" } });
    await fireEvent.load(screen.getByAltText("Phone, after"));
  }, undefined],
])("closes for good when %s, with the focus in the viewer", async (_name, lose, focused) => {
  const view = show([desktop], { mode: "side" });
  await clickPicture("Desktop, before");
  await lose(view);
  await closed();
  await waitFor(() => expect(screen.getByRole("region", { name: "Screenshots: Sample" }).contains(document.activeElement)).toBe(true));
  if (focused) expect(document.activeElement).toBe(screen.getByRole("button", { name: focused }));
  await view.rerender({ block: { type: "screenshots", id: "one", title: "Sample", for: { items: ["item"] }, shots: [desktop], mode: "side" } });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("stays open while a refresh keeps the shot, and opens an image again that a refresh brought back", async () => {
  const block = (caption: string) => ({ type: "screenshots" as const, id: "one", title: "Sample", caption, for: { items: ["item"] }, shots: [{ ...desktop, before: null }] });
  const view = show(block("").shots);
  await clickPicture("Desktop, after");
  await view.rerender({ block: block("Second") });
  expect(picture()).toBe("Desktop, after");
  await fireEvent.error(within(dialog()).getByRole("img"));
  await closed();
  expect(screen.queryByRole("button", { name: "Full size" })).toBeNull();

  await view.rerender({ block: block("Third") });
  expect(screen.queryByRole("dialog")).toBeNull();
  await fireEvent.load(view.container.querySelector('img[hidden][src="/image/b"]')!);
  await clickPicture("Desktop, after");
  expect(picture()).toBe("Desktop, after");
});

it("opens an image that came back in a tab, whose first source image never loads again", async () => {
  const block = () => ({ type: "screenshots" as const, id: "one", title: "Sample", for: { items: ["item"] }, shots: [phone, desktop], mode: "side" as const });
  const { container, rerender } = render(Screenshots, { library, switcher: "tabs", block: block() });
  const sources = () => [...container.querySelectorAll<HTMLImageElement>('img[hidden][src="/image/b"]')];
  await screen.findByRole("button", { name: "Full size" });
  const [failed] = sources();
  await fireEvent.load(container.querySelector('img[hidden][src="/image/a"]')!);
  await fireEvent.error(failed!);
  await rerender({ block: block() });
  await fireEvent.load(sources().find((image) => image !== failed)!);
  expect(failed!.isConnected).toBe(true);

  await fireEvent.click(await screen.findByRole("button", { name: "Open Phone, before, at full size" }));
  expect(picture()).toBe("Phone, before");
  await waitFor(() => expect(file).toHaveBeenCalledWith(AFTER));
});

it("lets a picture that stands alone turn upright, also at full size", async () => {
  // jsdom applies no component styles, so the rule is read.
  for (const source of [sideSource, fullSizeSource]) expect(source).not.toMatch(/\n {2}img \{[^}]*image-orientation: none;/);
  show([{ ...desktop, before: null }]);
  await clickPicture("Desktop, after");
  expect(within(dialog()).getByRole("img").classList.contains("as-stored")).toBe(false);
});

it("opens a compared pair as stored, in the same orientation as its comparison", async () => {
  show([desktop], { mode: "side" });
  await clickPicture("Desktop, before");
  expect(fullSizeSource).toMatch(/\n {2}img\.as-stored \{[^}]*image-orientation: none;/);
  expect(within(dialog()).getByRole("img").classList.contains("as-stored")).toBe(true);
  await fireEvent.click(within(dialog()).getByRole("button", { name: "Next picture" }));
  expect(picture()).toBe("Desktop, after");
  expect(within(dialog()).getByRole("img").classList.contains("as-stored")).toBe(true);
});

describe("the actual size", () => {
  let resized: () => void;
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
      constructor(run: () => void) { resized = run; }
      observe() { /* The test says when. */ }
      disconnect() { /* Nothing to stop. */ }
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  const actual = () => within(dialog()).queryByRole("button", { name: "Actual size" });
  const region = () => within(dialog()).queryByRole("region", { name: "Picture at its actual size" });
  /** jsdom lays nothing out, so the room for the picture is given here. */
  async function room(width: number, height: number) {
    const stage = within(dialog()).getByRole("img").parentElement!;
    Object.defineProperties(stage, { clientWidth: { value: width, configurable: true }, clientHeight: { value: height, configurable: true } });
    resized();
    await tick();
  }

  it("shows a picture larger than the window pixel for pixel in a place that scrolls, with the keyboard too", async () => {
    show([desktop], { mode: "side" });
    await clickPicture("Desktop, before");
    await room(1300, 800);
    expect(region()).toBeNull();
    await enter(actual()!);
    expect(actual()!.getAttribute("aria-pressed")).toBe("true");
    expect(within(dialog()).getByRole("img").style.width).toBe("1440px");
    expect(region()!.tabIndex).toBe(0);

    // The arrow keys scroll there, and step elsewhere. The next picture keeps the size.
    region()!.focus();
    expect(await fireEvent.keyDown(region()!, { key: "ArrowRight" })).toBe(true);
    expect(picture()).toBe("Desktop, before");
    await fireEvent.keyDown(actual()!, { key: "ArrowRight" });
    expect(picture()).toBe("Desktop, after");
    expect(region()).not.toBeNull();

    await fireEvent.click(actual()!);
    expect(region()).toBeNull();
    expect(within(dialog()).getByRole("img").style.width).toBe("");
  });

  it("is that of the image the library gives, where that is smaller than the recorded one", async () => {
    const carried = ({ width, height }: { width: number; height: number }) => ({ width: width / 2, height: height / 2 });
    render(Screenshots, { library: { ...library, carried }, block: { type: "screenshots", id: "one", title: "Sample", for: { items: ["item"] }, shots: [desktop], mode: "side" } });
    await clickPicture("Desktop, after");
    expect(dialog().textContent).toContain("720×480");
    await room(700, 800);
    await fireEvent.click(actual()!);
    expect(within(dialog()).getByRole("img").style.width).toBe("720px");
    await room(800, 800);
    expect(actual()).toBeNull();
  });

  it("has no button for a picture that fits, and keeps the focus in the sheet when the button goes", async () => {
    show([desktop], { mode: "side" });
    await clickPicture("Desktop, before");
    await room(1300, 800);
    await enter(actual()!);
    await room(1500, 1000);
    expect(actual()).toBeNull();
    expect(region()).toBeNull();
    expect(document.activeElement).toBe(within(dialog()).getByRole("button", { name: "Close" }));
  });
});

describe("the file", () => {
  it("names the picture at once, and its type and size when it has loaded", async () => {
    const { container } = show([desktop], { mode: "side" });
    await screen.findByRole("button", { name: "Full size" });
    const line = () => container.querySelector("[data-file]")!;
    expect(line().textContent).toBe("sha256:bbbbbbbbbbbb");
    expect(line().getAttribute("title")).toBe(AFTER);
    expect(file).not.toHaveBeenCalled();
    await fireEvent.load(container.querySelector('img[hidden][src="/image/b"]')!);
    await waitFor(() => expect(line().textContent).toBe("PNG · 153 KB · sha256:bbbbbbbbbbbb"));
    expect(file.mock.calls).toEqual([[AFTER]]);
  });

  it("is read once, while another image loads and when both sides are the same image", async () => {
    let answer: (file: ImageFile) => void = () => {};
    file.mockImplementation((of) => (of === BEFORE ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({ type: "image/png" })));
    const { container, unmount } = show([desktop], { mode: "side" });
    await screen.findByRole("button", { name: "Full size" });
    for (const image of ["a", "b"]) {
      await fireEvent.load(container.querySelector(`img[hidden][src="/image/${image}"]`)!);
      await tick();
    }
    expect(file.mock.calls).toEqual([[BEFORE], [AFTER]]);
    answer({ type: "image/png" });
    unmount();

    file.mockClear();
    show([{ ...desktop, after: BEFORE }], { mode: "side" });
    await fullSize();
    expect(file.mock.calls).toEqual([[BEFORE]]);
  });

  it("is told by the headers of the local daemon, without reading the image", async () => {
    const cancel = vi.fn();
    const headers = { "content-type": "image/png", "content-length": "153400" };
    const answers = [
      new Response(new ReadableStream({ cancel }), { headers }),
      new Response(new ReadableStream(), { headers: { "content-type": "image/png" } }),
      new Response("{}", { status: 404, headers: { "content-type": "application/json" } }),
    ];
    vi.stubGlobal("fetch", vi.fn(async () => answers.shift()));
    try {
      expect(await daemonLibrary.file(BEFORE)).toEqual({ type: "image/png", bytes: 153_400 });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(await daemonLibrary.file(BEFORE)).toEqual({ type: "image/png", bytes: undefined });
      expect(await daemonLibrary.file(BEFORE)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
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
