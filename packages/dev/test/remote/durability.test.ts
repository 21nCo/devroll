import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeRemoteInput } from "../../src/remote/receipt.js";

const calls = vi.hoisted(() => [] as string[]);
const failures = vi.hoisted(() => ({ directory: false }));
vi.mock("node:fs/promises", async (original) => ({
  ...await original<typeof import("node:fs/promises")>(),
  open: async (_file: string, mode: string) => ({
    chmod: async () => {}, writeFile: async () => {}, close: async () => {},
    sync: async () => {
      if (mode !== "wx" && failures.directory) throw Object.assign(new Error("Test directory sync failed"), { code: "EINVAL" });
      calls.push(mode === "wx" ? "file synced" : "directory synced");
    },
  }),
  rename: async () => { calls.push("journal installed"); },
  chmod: async () => {},
  writeFile: async () => {},
}));

it("syncs the journal file before replacement and its directory before reporting success", async () => {
  const journal = path.resolve("remote-source.json");
  for (const value of [{ pending: { operationId: "test-operation" } }, { acknowledged: { generation: 1 } }]) {
    await writeRemoteInput(journal, value);
  }
  const write = ["file synced", "journal installed", "directory synced"];
  expect(calls).toEqual([...write, ...write]);
});

it("fails closed if the journal directory could not be synced", async () => {
  failures.directory = true;
  try {
    await expect(writeRemoteInput(path.resolve("remote-source.json"), { pending: {} })).rejects.toThrow("Test directory sync failed");
  } finally { failures.directory = false; }
});
