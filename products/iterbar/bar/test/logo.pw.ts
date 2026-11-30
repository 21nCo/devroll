import { expect, inBar, mountBar, test } from "./support/fixtures.js";

test("the logo is the stack monogram: the pin over a faded and a solid variant, in the accent's text colour", async ({ page, openFixture }) => {
  await openFixture();
  await mountBar(page);
  const mark = await inBar(page, ".logo .logo-mark").evaluate((svg) => ({
    viewBox: svg.getAttribute("viewBox"),
    shapes: [...svg.children].map((shape) => ({
      tag: shape.tagName,
      fill: shape.getAttribute("fill"),
      opacity: shape.getAttribute("opacity"),
    })),
  }));
  expect(mark).toEqual({
    viewBox: "0 0 32 32",
    shapes: [
      { tag: "path", fill: "currentColor", opacity: null },
      { tag: "rect", fill: "currentColor", opacity: "0.45" },
      { tag: "rect", fill: "currentColor", opacity: null },
    ],
  });
});
