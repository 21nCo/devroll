import { win32 } from "node:path";
import { expect, it, vi } from "vitest";
import { assertDiffpanelStorageOwner } from "./paths.js";

vi.mock("node:path", async (original) => {
  const path = await original<typeof import("node:path")>();
  return {
    ...path,
    join: path.win32.join,
    resolve: (...parts: string[]) => path.win32.resolve("D:\\work", ...parts),
  };
});

it("folds a bare Windows drive to the same root used by daemon discovery", () => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const home = "D:";
    expect(win32.join(assertDiffpanelStorageOwner(home), "daemon.json")).toBe(win32.join(home, "daemon.json"));
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
});
