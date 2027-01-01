import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/svelte";
import type { ChartInteraction, ChartPoint, ChartSelectEvent, ChartSpec } from "chartfn/echarts";
import type { ReportLink, ReviewReportItem } from "diffpanel";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ReportDetail from "../../ReportDetail.svelte";
import { chartText, type ChartBlock, type ChartOf } from "./model";
import { CHART_PICTURES, type DrawPictures } from "./pictures";
import { coloursFromCss } from "./app-colours";

// A chart in the page, with a stand-in for ChartFn that keeps what it is given. Synthetic charts only.

const chartfn = vi.hoisted(() => {
  const handle = { update: vi.fn<(spec: unknown) => void>(), dispose: vi.fn(), resize: vi.fn(), highlight: vi.fn() };
  return { handle, render: vi.fn<(...args: unknown[]) => unknown>() };
});
vi.mock("chartfn/echarts", () => ({ fittingHeight: () => undefined, echartsAdapter: { name: "echarts" }, chartFn: () => ({ render: chartfn.render }) }));

const css = readFileSync(`${import.meta.dirname}/../../../app.css`, "utf8");
const schemes = coloursFromCss(css);
const root = document.documentElement;
let resized: () => void;
let systemChanged: () => void;

beforeEach(() => {
  chartfn.render.mockReset().mockReturnValue({ ok: true, result: chartfn.handle });
  for (const call of Object.values(chartfn.handle)) call.mockReset();
  vi.stubGlobal("ResizeObserver", class { constructor(changed: () => void) { resized = changed; } observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: (_: string, changed: () => void) => { systemChanged = changed; }, removeEventListener() {} }));
  // The page's styles. jsdom does not compute them from app.css, so they come from the root's own style.
  paint("light");
  root.dataset.theme = "light";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  root.removeAttribute("style");
  delete root.dataset.theme;
});

function paint(mode: "light" | "dark") {
  const names = [...css.matchAll(/(--dp-[\w-]+)\s*:/g)].map((match) => match[1]!);
  const rule = (selector: RegExp) => [...css.matchAll(selector)].map((match) => match[1]!).join(";");
  const text = rule(/(?:^|\n):root\s*\{([^{}]*)\}/g) + (mode === "dark" ? `;${rule(/:root\[data-theme="dark"\]\s*\{([^{}]*)\}/g)}` : "");
  for (const name of new Set(names)) {
    const value = [...text.matchAll(new RegExp(`${name}\\s*:\\s*([^;]+)`, "g"))].at(-1)?.[1];
    if (value) root.style.setProperty(name, value.trim());
  }
}

const LINE: ChartOf<"line"> = {
  type: "chart", kind: "line", title: "Open reviews", x: ["Mon", "Tue"], series: [{ label: "open", values: [4, 7] }, { label: "stale", values: [1, 0] }, { label: "new", values: [2, 2] }],
};
const DONUT: ChartOf<"donut"> = {
  type: "chart", kind: "donut", title: "Time", unit: "h", series: [
    { label: "features", value: 14, link: { url: "https://example.com/features" } }, { label: "repairs", value: 6, link: { to: "other" } }, { label: "nothing", value: 0 },
  ],
};
const BAR: ChartOf<"bar"> = {
  type: "chart", kind: "bar", title: "Merged", unit: "PRs", series: [
    { label: "alpha", value: 12, prev: 8, link: { to: "other", at: "top" } }, { label: "beta", value: 3 }, { label: "gamma", value: 0, link: { url: "https://example.com/gamma" } },
  ],
};

const item = (id: string, blocks: ReviewReportItem["report"]["blocks"]): ReviewReportItem =>
  ({ id, type: "report", title: id, summary: "A synthetic report.", report: { source: "sample-routine", blocks } });

async function show(chart: ChartBlock, navigate?: (link: ReportLink, from: string) => void) {
  const items = [item("sample", [chart]), item("other", [{ type: "text", id: "top", text: "Other." }])];
  const view = render(ReportDetail, { item: items[0]!, items, mode: "app", navigate });
  const figure = view.container.querySelector<HTMLElement>('[data-block="chart"]')!;
  const again = (next: ChartBlock) => view.rerender({ item: item("sample", [next]), items });
  await waitFor(() => expect(chartfn.render).toHaveBeenCalled());
  return { figure, again, unmount: view.unmount, legend: () => within(figure).queryAllByRole("button") };
}
const first = () => chartfn.render.mock.calls[0] as [HTMLElement, ChartSpec, Required<ChartInteraction>];
const latest = () => chartfn.handle.update.mock.lastCall![0] as ChartSpec;
const names = (spec: ChartSpec) => spec.data.series.map((series) => series.name);
const point = (dataIndex: number, seriesIndex = 0): ChartPoint => ({ seriesIndex, dataIndex, label: "", value: 0 });
const click = (dataIndex: number, keys: Partial<ChartSelectEvent> = {}): ChartSelectEvent =>
  ({ point: point(dataIndex), button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...keys });
const values = (figure: HTMLElement) => [...figure.querySelectorAll(".frame > .values li, .fallback > .values li")].map((row) => row.textContent);

describe("the drawing", () => {
  it("is given the chart in the page's colours, once, and goes with its page", async () => {
    const { unmount } = await show(LINE);
    const [box, spec] = first();
    expect(box.style.height).toBe("260px");
    expect(spec.options).toMatchObject({ tooltip: true, theme: schemes.light.theme });
    expect(names(spec)).toEqual(["open", "stale", "new"]);
    expect(chartfn.handle.update).not.toHaveBeenCalled();
    resized();
    expect(chartfn.handle.resize).toHaveBeenCalledOnce();
    unmount();
    expect(chartfn.handle.dispose).toHaveBeenCalledOnce();
  });

  it("is painted again when the page or the system changes its colours", async () => {
    await show(LINE);
    paint("dark");
    root.dataset.theme = "dark";
    await waitFor(() => expect(chartfn.handle.update).toHaveBeenCalled());
    expect(latest().options!.theme).toEqual(schemes.dark.theme);
    paint("light");
    delete root.dataset.theme;
    await waitFor(() => expect(latest().options!.theme).toEqual(schemes.light.theme));
    chartfn.handle.update.mockClear();
    systemChanged();
    await waitFor(() => expect(chartfn.handle.update).toHaveBeenCalled());
    expect(chartfn.render).toHaveBeenCalledOnce();
  });

  it("shows its values when a new size cannot be drawn", async () => {
    const { figure } = await show(LINE);
    chartfn.handle.resize.mockImplementation(() => { throw new Error("test failure"); });
    resized();
    await waitFor(() => expect(values(figure)).toEqual(chartText(LINE)));
  });

  it("makes room for the slider only when the chart can be zoomed", async () => {
    const x = Array.from({ length: 41 }, (_, index) => `d${index}`);
    await show({ ...LINE, x, series: [{ label: "a", values: x.map(() => 1) }] });
    expect(first()[1].options!.zoom).toBe(true);
    expect(Number.parseFloat(first()[0].style.height)).toBeGreaterThan(260);
  });
});

describe("the legend", () => {
  it("hides and shows a series, and never the last one", async () => {
    const { legend } = await show(LINE);
    const pressed = () => legend().map((button) => button.getAttribute("aria-pressed"));
    expect(legend().map((button) => button.textContent!.trim())).toEqual(["open", "stale", "new"]);
    expect(pressed()).toEqual(["true", "true", "true"]);
    await fireEvent.click(legend()[0]!);
    expect(pressed()).toEqual(["false", "true", "true"]);
    expect(names(latest())).toEqual(["stale", "new"]);
    // The others keep their colours.
    expect(latest().data.series.map((series) => series.color)).toEqual(schemes.light.theme.palette.slice(1, 3));
    await fireEvent.click(legend()[1]!);
    expect(legend()[2]!.getAttribute("aria-disabled")).toBe("true");
    chartfn.handle.update.mockClear();
    await fireEvent.click(legend()[2]!);
    expect(pressed()).toEqual(["false", "false", "true"]);
    expect(chartfn.handle.update).not.toHaveBeenCalled();
    await fireEvent.click(legend()[0]!);
    expect(names(latest())).toEqual(["open", "new"]);
  });

  it("says that the last one stays", async () => {
    const { figure, legend } = await show(LINE);
    expect(figure.querySelector(".hint")).toBeNull();
    await fireEvent.click(legend()[0]!);
    await fireEvent.click(legend()[1]!);
    expect(figure.querySelector(".hint")!.textContent).toBe("At least one stays visible.");
    expect(legend().map((button) => button.getAttribute("aria-describedby"))).toEqual([null, null, figure.querySelector(".hint")!.id]);
  });

  it("is plain text for a single series", async () => {
    const { figure, legend } = await show({ ...LINE, series: LINE.series.slice(0, 1) });
    expect(legend()).toEqual([]);
    expect(figure.querySelector(".legend")!.textContent!.trim()).toBe("open");
  });

  it("widens a stacked chart for the total of what is left", async () => {
    const { figure, legend } = await show({ type: "chart", kind: "stacked", title: "Net", categories: ["W1"], series: [{ label: "in", values: [1_000_000_000] }, { label: "out", values: [-999_999_999] }] });
    const width = () => Number.parseFloat(figure.querySelector<HTMLElement>(".drawing")!.style.minWidth);
    const before = width();
    await fireEvent.click(legend()[1]!);
    expect(width()).toBeGreaterThan(before);
    // The line that says so knows the same width; the style sheet shows it only where the frame is narrower.
    expect(figure.querySelector<HTMLElement>(".hint")!.style.getPropertyValue("--chart-width")).toBe(`${width()}px`);
  });

  it("says nothing about scrolling when the chart always fits its frame", async () => {
    const { figure } = await show(LINE);
    expect(figure.querySelector(".hint")).toBeNull();
  });

  it("keeps a slice that has a value", async () => {
    const { legend } = await show(DONUT);
    await fireEvent.click(legend()[0]!);
    // Only "nothing" would be left, which is 0.
    await fireEvent.click(legend()[1]!);
    expect(legend().map((button) => button.getAttribute("aria-pressed"))).toEqual(["false", "true", "true"]);
  });

  it("keeps what the reader has hidden when the same chart arrives again, and starts over with another", async () => {
    const { legend, again } = await show(LINE);
    await fireEvent.click(legend()[0]!);
    await again(structuredClone(LINE));
    expect(legend()[0]!.getAttribute("aria-pressed")).toBe("false");
    expect(chartfn.render).toHaveBeenCalledOnce();
    await again({ ...LINE, x: ["Wed", "Thu"] });
    await waitFor(() => expect(chartfn.render).toHaveBeenCalledTimes(2));
    expect(legend()[0]!.getAttribute("aria-pressed")).toBe("true");
  });

  it("is not there for bars, which are named beside them", async () => {
    expect((await show(BAR)).legend()).toEqual([]);
  });
});

describe("links on the marks", () => {
  it("open like the page's other links", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const navigate = vi.fn();
    await show(BAR, navigate);
    const { onSelect, isSelectable } = first()[2];
    expect([0, 1, 2].map((index) => isSelectable(point(index)))).toEqual([true, false, true]);
    onSelect(click(0));
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: "other", at: "top" }, "sample");
    expect(open).not.toHaveBeenCalled();
    onSelect(click(1));
    onSelect(click(1, { ctrlKey: true }));
    expect(open).not.toHaveBeenCalled();
    for (const keys of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }] as const) onSelect(click(0, keys));
    onSelect(click(2));
    expect(open.mock.calls).toEqual([
      ...Array<unknown>(4).fill(["#r-other--top", "_blank", "noopener,noreferrer"]), ["https://example.com/gamma", "_blank", "noopener,noreferrer"],
    ]);
    expect(navigate).toHaveBeenCalledOnce();
  });

  it("stay with their slice while another is hidden", async () => {
    const navigate = vi.fn();
    const { legend, figure } = await show(DONUT, navigate);
    await fireEvent.click(legend()[0]!);
    first()[2].onSelect(click(0));
    expect(navigate).toHaveBeenCalledWith({ to: "other" }, "sample");
    expect(within(within(figure).getByRole("list", { name: "Links in the chart" })).getAllByRole("link").map((link) => link.textContent)).toEqual(["repairs: 6 h"]);
    // The list of values keeps all of them.
    expect(within(figure.querySelector("details")!).getAllByRole("link")).toHaveLength(2);
  });

  it("have a real link for the keyboard, which marks its place in the drawing", async () => {
    const { figure } = await show(BAR);
    const links = within(within(figure).getByRole("list", { name: "Links in the chart" })).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([["alpha: 12 PRs, previously 8 PRs", "#r-other--top"], ["gamma: 0 PRs", "https://example.com/gamma"]]);
    await fireEvent.focusIn(links[1]!);
    expect(chartfn.handle.highlight).toHaveBeenLastCalledWith({ seriesIndex: 0, dataIndex: 2 });
    await fireEvent.focusOut(links[1]!);
    expect(chartfn.handle.highlight).toHaveBeenLastCalledWith(null);
  });
});

describe("a bar chart with a fixed end", () => {
  it("names the end under the drawing", async () => {
    const { figure, again } = await show({ ...BAR, max: 20 });
    const line = () => figure.querySelector(".frame .line")?.textContent;
    expect(line()).toBe("Scale ends at 20 PRs");
    await again(BAR);
    expect(line()).toBeUndefined();
  });
});

describe("a chart that is slow to load", () => {
  it("keeps a keyboard reader on their link as the values give way to the drawing", async () => {
    vi.useFakeTimers();
    try {
      const items = [item("sample", [BAR]), item("other", [{ type: "text", id: "top", text: "Other." }])];
      const { container } = render(ReportDetail, { item: items[0]!, items, mode: "app" });
      vi.advanceTimersByTime(10_000);
      flushSync();
      const link = within(container.querySelector<HTMLElement>(".fallback")!).getAllByRole("link")[1]!;
      link.focus();
      expect(document.activeElement).toBe(link);
      await vi.waitFor(() => expect(chartfn.render).toHaveBeenCalledOnce());
      flushSync();
      const links = within(container).getByRole("list", { name: "Links in the chart" });
      expect(document.activeElement).toBe(within(links).getByRole("link", { name: "gamma: 0 PRs" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("says so, then shows its values, and is still drawn when it arrives", async () => {
    vi.useFakeTimers();
    try {
      const { container } = render(ReportDetail, { item: item("sample", [LINE]), items: [], mode: "app" });
      const text = (selector: string) => container.querySelector(selector)?.textContent;
      expect(text(".wait")).toBe("Drawing the chart…");
      expect(values(container)).toEqual([]);
      // The mocked import answers only between two awaits, so the wait passes first.
      vi.advanceTimersByTime(10_000);
      flushSync();
      expect(text(".reason")).toBe("Drawing the chart…");
      expect(values(container)).toEqual(chartText(LINE));
      expect(container.querySelector(".wait")).toBeNull();
      expect(container.querySelector("details")!.closest(".chart-details.late")).not.toBeNull();
      expect(container.querySelector(".legend")!.closest(".chart-details.late")).not.toBeNull();
      await vi.waitFor(() => expect(chartfn.render).toHaveBeenCalledOnce());
      flushSync();
      expect(values(container)).toEqual([]);
      expect([container.querySelector(".late, .wait"), container.querySelector("details")!.open]).toEqual([null, false]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a chart that cannot be drawn", () => {
  it.each([["app", "pie"], ["app", "donut"], ["export", "pie"], ["export", "donut"]] as const)(
    "shows the supplied zero-valued slices in %s mode for a %s",
    (mode, kind) => {
      const block = { ...DONUT, kind, series: DONUT.series.map((slice) => ({ ...slice, value: 0 })) };
      const items = [item("sample", [block]), item("other", [])];
      const draw = vi.fn<DrawPictures>();
      const { container } = render(ReportDetail, {
        props: { item: items[0]!, items, mode },
        context: new Map(mode === "export" ? [[CHART_PICTURES, draw]] : []),
      });
      expect(within(container).getByText("No data.")).toBeTruthy();
      expect(values(container)).toEqual(["features: 0 h", "repairs: 0 h", "nothing: 0 h"]);
      expect(within(container).getByRole("link", { name: /^features:\s*0 h$/ }).getAttribute("href")).toBe("https://example.com/features");
      expect(within(container).getByRole("link", { name: /^repairs:\s*0 h$/ }).getAttribute("href")).toBe("#r-other");
      expect(chartfn.render).not.toHaveBeenCalled();
      expect(draw).not.toHaveBeenCalled();
    },
  );

  it("shows its values with their links when ChartFn refuses it", async () => {
    chartfn.render.mockReturnValue({ ok: false, error: { code: "SPEC_INVALID", message: "", details: {} } });
    const { figure } = await show(BAR);
    await waitFor(() => expect(values(figure)).toEqual(chartText(BAR)));
    expect(within(figure).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["#r-other--top", "https://example.com/gamma"]);
    expect(figure.querySelector(".canvas, .legend")).toBeNull();
  });

  it.each([
    ["ChartFn throws", () => chartfn.render.mockImplementation(() => { throw new Error("test failure"); })],
    ["a colour is not one it can use", () => root.style.setProperty("--dp-card", "rgb(0 0 0 / .5)")],
  ])("shows its values when %s", async (_name, spoil) => {
    spoil();
    const view = render(ReportDetail, { item: item("sample", [LINE]), items: [], mode: "app" });
    await waitFor(() => expect(values(view.container)).toEqual(chartText(LINE)));
  });

  it("shows its values when a later update fails", async () => {
    const { figure, legend } = await show(LINE);
    chartfn.handle.update.mockImplementation(() => { throw new Error("test failure"); });
    await fireEvent.click(legend()[0]!);
    await waitFor(() => expect(values(figure)).toEqual(chartText(LINE)));
    expect(chartfn.handle.dispose).toHaveBeenCalledOnce();
  });
});

describe("a chart in an export", () => {
  const exported = (chart: ChartBlock, draw: DrawPictures) =>
    render(ReportDetail, { props: { item: item("sample", [chart]), items: [], mode: "export" }, context: new Map([[CHART_PICTURES, draw]]) }).container.querySelector<HTMLElement>('[data-block="chart"]')!;

  it("shows the finished pictures with a legend in plain text", () => {
    const figure = exported(DONUT, () => ({ pictures: [{ size: "wide", width: 760, svg: "<svg data-picture></svg>" }] }));
    expect(figure.querySelectorAll("[data-picture]")).toHaveLength(1);
    expect([...figure.querySelectorAll(".legend .entry")].map((entry) => entry.textContent!.trim())).toEqual(["features14 h", "repairs6 h", "nothing0 h"]);
    expect([...figure.querySelectorAll("details li")].map((row) => row.textContent)).toEqual(chartText(DONUT));
    expect(within(figure).getAllByRole("link")).toHaveLength(2);
    expect(figure.querySelector("button, .canvas")).toBeNull();
    expect(chartfn.render).not.toHaveBeenCalled();
  });

  it("shows the values with their links when there is no picture", () => {
    const figure = exported(DONUT, () => undefined);
    expect(values(figure)).toEqual(chartText(DONUT));
    expect(within(figure).getAllByRole("link")).toHaveLength(2);
  });
});
