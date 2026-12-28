import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { parseCss, type AST } from "svelte/compiler";
import { afterEach, describe, expect, it } from "vitest";
import Compare from "./Compare.svelte";
import { COMPARE_MODES, libraryPair, type PairDiff } from "./pair";
import sidesSource from "./Sides.svelte?raw";
import tagSource from "./SideTag.svelte?raw";
import sliderSource from "./Slider.svelte?raw";

// Synthetic pairs only: the repository is public.
const size = { width: 200, height: 100 };
const diff: PairDiff = { ...size, changedPixels: 640, totalPixels: 20_000, areas: [{ x: 10, y: 20, width: 30, height: 40 }] };
const pair = (extra: Partial<PairDiff> = {}) =>
  libraryPair("Sample page", { ref: `sha256:${"a".repeat(64)}`, ...size }, { ref: `sha256:${"b".repeat(64)}`, ...size }, { ...diff, ...extra });

const summary = (container: HTMLElement) => container.querySelector("[data-compare-summary]")!;
const tag = (container: HTMLElement, text: string) => [...container.querySelectorAll(".tag")].find((entry) => entry.textContent === text)!;

afterEach(cleanup);

it("puts an icon before the name of every mode", () => {
  render(Compare, { pair: pair() });
  const buttons = within(screen.getByRole("group", { name: "Compare mode" })).getAllByRole("button");
  expect(buttons.map((button) => button.textContent)).toEqual(COMPARE_MODES.map(({ label }) => label));
  const icons = buttons.map((button) => button.querySelector('svg[aria-hidden="true"] path')?.getAttribute("d"));
  expect(icons.every(Boolean)).toBe(true);
  expect(new Set(icons).size).toBe(5);
});

it("gives the slider a round handle that moves with the divider", () => {
  const { container } = render(Compare, { pair: pair(), mode: "slider" });
  expect(container.querySelectorAll("[data-divider] .handle svg")).toHaveLength(2);
});

it("leaves room for the slider's labels over a short image, which would cut them off", () => {
  // jsdom lays nothing out, so the room is read from the styles: the labels start 8px down and are 18px high.
  expect(sliderSource).toContain(".ends { position: absolute; inset: 8px 8px auto;");
  expect(tagSource).toContain("height: 18px;");
  expect(Number(/\.stack\) \{[^}]*min-height: (\d+)px;/.exec(sliderSource)?.[1])).toBeGreaterThanOrEqual(8 + 18);
});

it("states the change in a coloured label, with a check when nothing changed", () => {
  const { container, unmount } = render(Compare, { pair: pair() });
  expect(summary(container).classList).toContain("chip");
  expect(summary(container).classList).toContain("accent");
  expect(summary(container).querySelector("svg")).toBeNull();
  unmount();
  const same = render(Compare, { pair: pair({ changedPixels: 0, areas: [] }) }).container;
  expect(summary(same).textContent).toBe("No visible change");
  expect(summary(same).classList).toContain("ok");
  expect(summary(same).querySelector("svg")).not.toBeNull();
});

it.each(["side", "slider", "onion"] as const)("sets After apart from Before in the mode %s", (mode) => {
  const { container } = render(Compare, { pair: pair(), mode });
  expect(tag(container, "After").classList).toContain("after");
  expect(tag(container, "Before").classList).not.toContain("after");
});

it("names the image that Toggle shows on the picture, After in its own colour", async () => {
  const { container } = render(Compare, { pair: pair(), mode: "toggle" });
  const tags = () => [...container.querySelectorAll(".stack .tag")].map((entry) => entry.textContent);
  expect(tags()).toEqual(["Before"]);
  expect(tag(container, "Before").classList).not.toContain("after");
  await fireEvent.click(screen.getByRole("button", { name: "After" }));
  expect(tags()).toEqual(["After"]);
  expect(tag(container, "After").classList).toContain("after");
});

describe("Side by side", () => {
  // jsdom lays nothing out, so the rules of the place are read and applied to a width here.
  const rules = parseCss(/<style>([\s\S]*)<\/style>/.exec(sidesSource)![1]!).children;
  const value = (block: AST.CSS.Block | null, property: string) =>
    block?.children.find((child): child is AST.CSS.Declaration => child.type === "Declaration" && child.property === property)?.value;
  const columnsOf = (children: AST.CSS.Block["children"] | typeof rules) => {
    return children.map((child) => (child.type === "Rule" ? value(child.block, "grid-template-columns") : undefined)).find(Boolean);
  };
  function columns(width: number) {
    const narrow = rules.filter((rule): rule is AST.CSS.Atrule => rule.type === "Atrule" && rule.name === "container")
      .find(({ prelude }) => width <= Number(/^\(max-width: (\d+)px\)$/.exec(prelude)![1]));
    return columnsOf(narrow?.block?.children ?? rules);
  }

  it("stands under each other in a narrow place and next to each other in a wide one, whatever the window", () => {
    expect(columns(278)).toBe("minmax(0, 1fr)");
    expect(columns(560)).toBe("minmax(0, 1fr)");
    expect(columns(561)).toBe("repeat(2, minmax(0, 1fr))");
    expect(sidesSource).toMatch(/\.place \{[^}]*container-type: inline-size;/);
    expect(sidesSource).not.toContain("@media");
    const { container } = render(Compare, { pair: pair(), mode: "side" });
    expect(container.querySelectorAll(".place > .sides > figure")).toHaveLength(2);
  });
});
