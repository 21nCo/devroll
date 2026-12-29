import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import segmentsSource from "../../shell/Segments.svelte?raw";
import type { ScreenshotsEvidence } from "./compare/pair";
import { daemonLibrary, tabLabels, type LibraryDiff, type Shot } from "./library";
import Screenshots from "./Screenshots.svelte";

// Synthetic data only: the repository is public.
const ref = (digit: string) => `sha256:${digit.repeat(64)}`;
const [A, B, C, D] = [ref("a"), ref("b"), ref("c"), ref("d")];
const shot = (id: string, label: string, before: string | null, after: string | null): Shot =>
  ({ id, label, viewport: { width: 1440, height: 900 }, before, after });
const desktop = shot("desktop", "Desktop", A, B);
const phone = shot("phone", "Phone", A, C);
const tablet = shot("tablet", "Tablet", A, D);

const diff = (changedPixels = 1296): LibraryDiff => ({
  beforeSize: { width: 144, height: 90 }, afterSize: { width: 144, height: 90 }, width: 144, height: 90,
  changedPixels, totalPixels: 12960, areas: [],
});
const props = (shots: Shot[]) => ({
  block: { type: "screenshots", id: "checkout", title: "Checkout", for: { items: ["one"] }, shots } satisfies ScreenshotsEvidence,
  library: daemonLibrary, switcher: "tabs" as const,
});

/** What the daemon answers for each pair; a comparison unless a test says otherwise. */
let answer: (before: string, after: string) => Response | Promise<Response>;
let asked: string[];
beforeEach(() => {
  asked = [];
  answer = () => Response.json(diff());
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const query = new URL(path, "https://example.test").searchParams;
    const [before, after] = [query.get("before")!, query.get("after")!];
    asked.push(`${before} ${after}`);
    return answer(before, after);
  }));
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const timesAsked = (before: string, after: string) => asked.filter((pair) => pair === `${before} ${after}`).length;
const status = (code: number) => new Response(null, { status: code });
const tab = (name: string | RegExp) => screen.getByRole("tab", { name });
const selected = () => screen.getAllByRole("tab").filter((entry) => entry.getAttribute("aria-selected") === "true");
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
/** The hidden images that check whether a source is in the library. jsdom loads none, so a test reports for them. */
const checks = (container: HTMLElement, of: string) =>
  [...container.querySelectorAll<HTMLImageElement>(`img[hidden][src="/api/assets/${encodeURIComponent(of)}"]`)];

/** Holds back the answers for a pair until the returned function runs. */
function hold(before: string, after: string): () => void {
  const next = answer;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  answer = async (...pair) => {
    if (pair[0] === before && pair[1] === after) await ready;
    return next(...pair);
  };
  return release;
}

describe("the status", () => {
  it("shows on a card with one viewport, also when an image is missing", async () => {
    const { container } = render(Screenshots, props([desktop]));
    expect((await screen.findByTitle("Changed")).nextElementSibling?.textContent).toBe("Changed");
    expect(screen.queryByRole("tab")).toBeNull();
    await fireEvent.error(checks(container, A)[0]!);
    expect(screen.getByTitle("Missing").nextElementSibling?.textContent).toBe("Missing");
    expect(screen.queryByTitle("Changed")).toBeNull();
  });

  it.each([404, 422, 503])("says that a comparison answered with %i is unavailable, and still shows both images", async (code) => {
    answer = (_, after) => after === C ? status(code) : Response.json(diff());
    const { container } = render(Screenshots, props([desktop, phone]));
    await waitFor(() => expect(tab("Desktop Changed")).toBeTruthy());
    await settled();
    // An image that is still on its way can turn out to be missing.
    expect(tab("Phone")).toBeTruthy();
    await fireEvent.load(checks(container, A)[0]!);
    await fireEvent.load(checks(container, C)[0]!);
    expect(tab("Phone Unavailable")).toBeTruthy();
    await fireEvent.click(tab(/^Phone/));
    expect(await screen.findByText("Comparison unavailable")).toBeTruthy();
    expect(screen.getByAltText("Phone, before")).toBeTruthy();
    expect(screen.getByAltText("Phone, after")).toBeTruthy();
  });
});

describe("a comparison", () => {
  it("is asked for once when its viewport opens before the background answer arrives", async () => {
    const release = hold(A, C);
    render(Screenshots, props([desktop, phone]));
    await waitFor(() => expect(tab("Desktop Changed")).toBeTruthy());
    expect(timesAsked(A, C)).toBe(1);
    await fireEvent.click(tab("Phone"));
    expect(screen.getByText("Loading comparison…")).toBeTruthy();
    release();
    expect(await screen.findByAltText("Phone, before")).toBeTruthy();
    expect(timesAsked(A, C)).toBe(1);
  });

  it("joins a pending background comparison when a different shot of the same pair opens", async () => {
    const release = hold(A, C);
    const twin = { ...phone, id: "twin", label: "Twin" };
    const { unmount } = render(Screenshots, props([desktop, phone, twin]));
    try {
      await waitFor(() => expect(timesAsked(A, C)).toBe(1));
      await fireEvent.click(tab("Twin"));
      expect(screen.getByText("Loading comparison…")).toBeTruthy();
      expect(timesAsked(A, C)).toBe(1);
      release();
      expect(await screen.findByAltText("Twin, before")).toBeTruthy();
      expect(timesAsked(A, C)).toBe(1);
    } finally {
      unmount();
      release();
    }
  });

  it.each([404, 422])("that answers %i is asked for once by both loaders, however often its viewport opens", async (code) => {
    answer = (_, after) => after !== C ? Response.json(diff()) : code === 404 ? status(404)
      : Response.json({ error: { code: "diff_too_large" } }, { status: 422 });
    // The second shot of the pair is loaded in the background, after the open one is answered.
    render(Screenshots, props([phone, desktop, { ...phone, id: "twin", label: "Twin" }]));
    expect(await screen.findByText("Comparison unavailable")).toBeTruthy();
    await waitFor(() => expect(tab("Desktop Changed")).toBeTruthy());
    await settled();
    for (const name of [/^Desktop/, /^Twin/, /^Phone/]) {
      await fireEvent.click(tab(name));
      await settled();
    }
    expect(timesAsked(A, C)).toBe(1);
  });

  it("that failed on the way is asked for again when its viewport opens", async () => {
    let failures = 1;
    answer = (_, after) => after === C && failures-- > 0 ? status(503) : Response.json(diff());
    render(Screenshots, props([desktop, phone]));
    await waitFor(() => expect(timesAsked(A, C)).toBe(1));
    await settled();
    await fireEvent.click(tab("Phone"));
    await waitFor(() => expect(tab("Phone Changed")).toBeTruthy());
    expect(screen.queryByText("Comparison unavailable")).toBeNull();
    expect(timesAsked(A, C)).toBe(2);
  });

  it("retries a damaged mask when its viewport reopens after repair", async () => {
    answer = (_, after) => after === C ? Response.json({ error: { code: "corrupt_image" } }, { status: 422 }) : Response.json(diff());
    render(Screenshots, props([phone, desktop]));
    expect(await screen.findByText("Comparison unavailable")).toBeTruthy();
    await fireEvent.click(tab(/^Desktop/));
    answer = () => Response.json(diff());
    await fireEvent.click(tab(/^Phone/));
    await waitFor(() => expect(tab("Phone Changed")).toBeTruthy());
    expect(timesAsked(A, C)).toBe(2);
  });

  it("waits for a viewport to open before retrying a failed background comparison shared by two shots", async () => {
    let failures = 1;
    answer = (_, after) => after === C && failures-- > 0 ? status(503) : Response.json(diff());
    const twin = { ...phone, id: "twin", label: "Twin" };
    render(Screenshots, props([desktop, phone, twin, tablet]));
    await waitFor(() => expect(tab("Tablet Changed")).toBeTruthy());
    expect(timesAsked(A, C)).toBe(1);
    await fireEvent.click(tab(/^Twin/));
    await waitFor(() => expect(tab("Twin Changed")).toBeTruthy());
    expect(timesAsked(A, C)).toBe(2);
  });

  it("is shared by shots with the same two images", async () => {
    render(Screenshots, props([desktop, { ...desktop, id: "again", label: "Again" }]));
    await waitFor(() => expect(tab("Desktop Changed")).toBeTruthy());
    expect(tab("Again Changed")).toBeTruthy();
    await fireEvent.click(tab(/^Again/));
    expect(screen.getByAltText("Again, before")).toBeTruthy();
    await settled();
    expect(asked).toEqual([`${A} ${B}`]);
  });

  it("leaves the divider in its place while the next one loads", async () => {
    const release = hold(A, C);
    render(Screenshots, props([desktop, phone]));
    await fireEvent.input(await screen.findByRole("slider"), { target: { value: "20" } });
    await fireEvent.click(tab("Phone"));
    expect(screen.getByText("Loading comparison…")).toBeTruthy();
    expect(screen.queryByRole("slider")).toBeNull();
    release();
    expect((await screen.findByRole<HTMLInputElement>("slider")).value).toBe("20");
  });
});

it("shares filmstrip comparisons without marking shots that have never opened", async () => {
  const twin = { ...desktop, id: "twin", label: "Twin" };
  const { block, library } = props([desktop, twin]);
  render(Screenshots, { block, library, switcher: "strip" });
  await screen.findByRole("button", { name: /^Desktop Changed/ });
  const unopened = screen.getByRole("button", { name: /^Twin/ });
  expect(unopened.textContent).not.toContain("Changed");
  await fireEvent.click(unopened);
  expect(await screen.findByRole("button", { name: /^Twin Changed/ })).toBeTruthy();
  expect(timesAsked(A, B)).toBe(1);
});

it("centers the filmstrip divider when an uncached comparison replaces the slider", async () => {
  const release = hold(A, C);
  const { block, library } = props([desktop, phone]);
  const { unmount } = render(Screenshots, { block: { ...block, mode: "slider" }, library, switcher: "strip" });
  try {
    await fireEvent.input(await screen.findByRole("slider"), { target: { value: "20" } });
    await fireEvent.click(screen.getByRole("button", { name: /^Phone/ }));
    expect(screen.getByText("Loading comparison…")).toBeTruthy();
    expect(screen.queryByRole("slider")).toBeNull();
    release();
    expect((await screen.findByRole<HTMLInputElement>("slider")).value).toBe("50");
  } finally {
    unmount();
    release();
  }
});

it("keeps the filmstrip full-size heading when viewport labels collide", async () => {
  const twin = { ...desktop, id: "twin" };
  const { block, library } = props([desktop, twin]);
  const { container } = render(Screenshots, { block: { ...block, mode: "side" }, library, switcher: "strip" });
  const [, second] = await screen.findAllByRole("button", { name: /^Desktop/ });
  await fireEvent.click(second!);
  const fullSize = await screen.findByRole<HTMLButtonElement>("button", { name: "Full size" });
  for (const image of checks(container, B)) await fireEvent.load(image);
  expect(fullSize.disabled).toBe(false);
  await fireEvent.click(fullSize);
  expect(screen.getByRole("dialog", { name: "Screenshot: After · Desktop · 1440×900" })).toBeTruthy();
  expect(screen.getByText("After · Desktop · 1440×900", { exact: true })).toBeTruthy();
});

it("checks a missing image again when its tab opens", async () => {
  const { container } = render(Screenshots, props([desktop, phone]));
  const [failed] = checks(container, C);
  await fireEvent.error(failed!);
  expect(tab("Phone Missing")).toBeTruthy();
  await fireEvent.click(tab(/^Phone/));
  expect(screen.getByText("The after image is missing from the library")).toBeTruthy();
  const again = checks(container, C).find((image) => image !== failed);
  await fireEvent.load(again!);
  expect(screen.queryByText("The after image is missing from the library")).toBeNull();
  expect(await screen.findByAltText("Phone, after")).toBeTruthy();
  expect(tab("Phone Changed")).toBeTruthy();
});

it.each([404, 503])("retries once when a comparison from before image recovery returns %i", async (code) => {
  let attempts = 0;
  answer = (_, after) => after === C && attempts++ === 0 ? status(code) : Response.json(diff());
  // Capture the first response at request time so recovery does not change what that request returns.
  const next = answer;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  answer = async (before, after) => {
    const response = next(before, after);
    if (after === C && attempts === 1) await ready;
    return response;
  };
  const { container, unmount } = render(Screenshots, props([desktop, phone]));
  try {
    await waitFor(() => expect(timesAsked(A, C)).toBe(1));
    const [failed] = checks(container, C);
    await fireEvent.error(failed!);
    await fireEvent.click(tab(/^Phone/));
    await fireEvent.load(checks(container, C).find((image) => image !== failed)!);
    expect(timesAsked(A, C)).toBe(1);
    release();
    await waitFor(() => expect(tab("Phone Changed")).toBeTruthy());
    expect(timesAsked(A, C)).toBe(2);
  } finally {
    unmount();
    release();
  }
});

it.each([404, 503])("sends one shared request when an image recovers but the comparison still answers %i", async (code) => {
  answer = (_, after) => after === C ? status(code) : Response.json(diff());
  const twin = { ...phone, id: "twin", label: "Twin" };
  const { container } = render(Screenshots, props([desktop, phone, twin, tablet]));
  // Tablet comes after both copies of the failed pair, so its status confirms the background request settled.
  await waitFor(() => expect(tab("Tablet Changed")).toBeTruthy());
  expect(timesAsked(A, C)).toBe(1);
  const [failed] = checks(container, C);
  await fireEvent.error(failed!);
  await fireEvent.click(tab("Phone Missing"));
  await fireEvent.load(checks(container, C).find((image) => image !== failed)!);
  expect(await screen.findByText("Comparison unavailable")).toBeTruthy();
  await settled();
  expect(timesAsked(A, C)).toBe(2);
});

describe("a refresh that changes the shots", () => {
  it("keeps the focus on the tab of the same shot", async () => {
    const { rerender } = render(Screenshots, props([desktop, phone]));
    await fireEvent.click(tab(/^Phone/));
    tab(/^Phone/).focus();
    for (const shots of [[tablet, phone, desktop], [phone, tablet]]) {
      await rerender(props(shots));
      await waitFor(() => expect(document.activeElement).toBe(tab(/^Phone/)));
      expect(selected()).toEqual([tab(/^Phone/)]);
    }
    await fireEvent.keyDown(document.activeElement!, { key: "]" });
    expect(selected()).toEqual([tab(/^Tablet/)]);
  });

  it("moves the focus to the open tab when the shot is gone", async () => {
    const { rerender } = render(Screenshots, props([desktop, phone]));
    await fireEvent.click(tab(/^Phone/));
    tab(/^Phone/).focus();
    await rerender(props([tablet, desktop]));
    await waitFor(() => expect(document.activeElement).toBe(tab(/^Tablet/)));
    expect(selected()).toEqual([tab(/^Tablet/)]);
  });

  it("moves the focus to the card when only one viewport remains", async () => {
    const { rerender } = render(Screenshots, props([desktop, phone]));
    tab(/^Phone/).focus();
    await rerender(props([phone]));
    expect(screen.queryByRole("tab")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("region", { name: "Screenshots: Checkout" })));
  });

  it("takes no focus from elsewhere", async () => {
    const { rerender } = render(Screenshots, props([desktop, phone]));
    await rerender(props([tablet, desktop]));
    await settled();
    expect(document.activeElement).toBe(document.body);
  });
});

it("names an existing panel on every tab, and shows only the open one", async () => {
  const { container } = render(Screenshots, props([desktop, phone, tablet]));
  await screen.findByRole("slider");
  for (const name of [/^Desktop/, /^Phone/, /^Tablet/]) {
    await fireEvent.click(tab(name));
    await waitFor(() => {
      const panels = screen.getAllByRole("tab").map((entry) => container.querySelector(`[id="${entry.getAttribute("aria-controls")}"]`));
      expect(new Set(panels).size).toBe(3);
      expect(panels.every((panel) => panel?.getAttribute("role") === "tabpanel")).toBe(true);
      expect(screen.getAllByRole("tabpanel")).toEqual([container.querySelector(`[id="${tab(name).getAttribute("aria-controls")}"]`)]);
    });
  }
});

describe("tab labels", () => {
  it("end differently when the shots have nothing else to tell them apart", () => {
    const same = { ...desktop, theme: "light", state: "Empty" } as const;
    expect(tabLabels([same, { ...same, id: "second" }, { ...same, id: "third" }]))
      .toEqual(["Desktop · 1440×900 · light · Empty", "Desktop · 1440×900 · light · Empty (2)", "Desktop · 1440×900 · light · Empty (3)"]);
  });

  it("leave a shot its own label when another one's ending makes the same", () => {
    const light = { ...desktop, theme: "light" } as const;
    expect(tabLabels([light, { ...light, id: "dark", theme: "dark" }, { ...phone, label: "Desktop · dark" }]))
      .toEqual(["Desktop · light", "Desktop · dark (2)", "Desktop · dark"]);
  });

  it("skip a number that another shot's label already ends in", () => {
    const labels = tabLabels([desktop, { ...desktop, id: "second" }, { ...phone, label: "Desktop · 1440×900 (2)" }]);
    expect(labels).toEqual(["Desktop · 1440×900", "Desktop · 1440×900 (3)", "Desktop · 1440×900 (2)"]);
  });

  it("skips a suffix that only differs by whitespace the browser collapses", () => {
    const labels = tabLabels([desktop, { ...desktop, id: "second" }, { ...phone, label: "Desktop · 1440×900  (2)" }]);
    expect(labels).toEqual(["Desktop · 1440×900", "Desktop · 1440×900 (3)", "Desktop · 1440×900  (2)"]);
  });
});

it("takes the corners of a row of segments from the shape tokens", () => {
  // The test page has no styles, so this reads the rules themselves.
  expect([...segmentsSource.matchAll(/border-radius: ([^;]+);/g)].map(([, value]) => value))
    .toEqual(["var(--dp-radius)", "var(--uifn-shape-tab-radius, calc(var(--dp-radius) - 2px))"]);
});
