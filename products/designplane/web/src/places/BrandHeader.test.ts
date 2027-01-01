import { fireEvent, render } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import BrandHeader from "./BrandHeader.svelte";

it("shows the brand's full name and one control for the colours of all places", async () => {
  const name = "Tern for long walks";
  const change = vi.fn();
  const { getByRole, getAllByRole, rerender } = render(BrandHeader, { name, change, theme: "light" });
  expect(getByRole("heading", { name })).toBeTruthy();
  expect(getAllByRole("group", { name: "Colours of the places" })).toHaveLength(1);
  expect(getByRole("button", { name: "Light", pressed: true })).toBeTruthy();
  await fireEvent.click(getByRole("button", { name: "Both" }));
  expect(change).toHaveBeenCalledWith("both");
  await rerender({ theme: "both" });
  expect(getByRole("button", { name: "Both", pressed: true })).toBeTruthy();
});
