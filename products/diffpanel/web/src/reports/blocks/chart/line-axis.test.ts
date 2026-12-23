import { cleanup, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import LineChart from "./LineChart.svelte";
import { lineLeft, type ChartOf } from "./model";

// Synthetic charts only: the repository is public.

const WIDTH = 560;

function draw(values: number[]) {
  const chart: ChartOf<"line"> = {
    type: "chart", kind: "line", title: "Sample", x: values.map((_, index) => `P${index + 1}`), series: [{ label: "sample", values }],
  };
  const { container } = render(LineChart, { chart });
  const svg = container.querySelector("svg")!;
  expect(svg.getAttribute("viewBox")).toBe(`0 0 ${WIDTH} 160`);
  const numbers = [...svg.querySelectorAll(".grid + .axis")].map((text) => ({ text: text.textContent!, end: Number(text.getAttribute("x")), anchor: text.getAttribute("text-anchor") }));
  expect(numbers).toHaveLength(3);
  const lines = [...svg.querySelectorAll(".grid")].map((line) => [Number(line.getAttribute("x1")), Number(line.getAttribute("x2"))]);
  const points = [...svg.querySelectorAll("circle")].map((point) => Number(point.getAttribute("cx")));
  const path = svg.querySelector("path")!.getAttribute("d")!;
  return { numbers, lines, points, path };
}

afterEach(cleanup);

describe("a line chart's left axis", () => {
  it.each([
    ["1,200,000", [300_000, 1_200_000]],
    ["-1,000", [-1000, 0]],
    ["-0.0004", [-0.0004, -0.0001]],
  ])("has room for %s in full", (longest, values) => {
    const { numbers, lines, points, path } = draw(values);
    expect(numbers.map((number) => number.text)).toContain(longest);
    for (const number of numbers) {
      expect(number.anchor).toBe("end");
      expect(number.end).toBeGreaterThanOrEqual(6 * number.text.length);
    }
    // The points, the line and the grid lines all start right of the numbers, at one place.
    const left = lines[0]![0]!;
    expect(left).toBeGreaterThan(numbers[0]!.end);
    expect(lines.map(([start]) => start)).toEqual([left, left, left]);
    expect(points[0]).toBe(left);
    expect(path.startsWith(`M${left.toFixed(1)},`)).toBe(true);
  });

  it.each([["10", [4, 7, 2]], ["1,000", [200, 1000, 400]]])("keeps its place when the longest number is %s", (longest, values) => {
    const { numbers, lines, points } = draw(values);
    expect(numbers.at(-1)!.text).toBe(longest);
    expect(numbers.map((number) => number.end)).toEqual([28, 28, 28]);
    expect(lines).toEqual([[34, 544], [34, 544], [34, 544]]);
    expect(points).toEqual([34, 289, 544]);
  });

  it("keeps a single point in the middle and the last point 16 units from the right edge", () => {
    const single = draw([1_200_000]);
    const [start, end] = single.lines[0]!;
    expect(start).toBeGreaterThan(34);
    expect(single.points).toEqual([(start! + end!) / 2]);
    expect(draw([300_000, 600_000, 1_200_000]).points.at(-1)).toBe(WIDTH - 16);
  });

  it("measures the longest number, wherever it is on the axis, up to a limit", () => {
    expect(lineLeft([0, 5, 10])).toBe(34);
    expect(lineLeft([0, 5000, 10_000])).toBe(46);
    expect(lineLeft([0, 1234.5, 2469])).toBe(52);
    expect(lineLeft([0, 5e29, 1e30])).toBe(200);
  });
});
