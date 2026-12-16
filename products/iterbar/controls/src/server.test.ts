// @vitest-environment node
import { PAGE_API_GLOBAL } from "@iterbar/core";
import { expect, it, vi } from "vitest";
import { registerDevControl } from "./index.js";

it("registers nothing and installs no globals without a browser window", () => {
  const source = vi.fn();
  const unregister = registerDevControl({ id: "count", label: "Count", kind: "value" }, source);
  unregister();
  expect(source).not.toHaveBeenCalled();
  expect(PAGE_API_GLOBAL in globalThis).toBe(false);
  expect(Symbol.for("iterbar.controls.registry.v1") in globalThis).toBe(false);
  expect(Symbol.for("iterbar.variants.registry.v1") in globalThis).toBe(false);
  expect(() => registerDevControl({ id: "bad id", label: "Bad", kind: "action" }, () => {})).toThrow(/id must be/);
});
