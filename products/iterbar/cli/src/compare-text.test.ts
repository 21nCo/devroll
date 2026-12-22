import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareText } from "./compare-text.js";
import { listFiles } from "./store/files.js";
import { temporaryProject } from "./store/test-support/helpers.js";

let root: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ root, cleanup } = await temporaryProject());
});

afterEach(async () => {
  await cleanup();
});

describe("compareText", () => {
  it("orders by UTF-16 code unit, not by locale", () => {
    expect(["é", "a", "_", "Z", "10", "9", "a"].sort(compareText)).toEqual(["10", "9", "Z", "_", "a", "a", "é"]);
    expect(compareText("a", "a")).toBe(0);
  });
});

describe("listFiles", () => {
  it("lists nested files by code unit, relative to the directory", async () => {
    const directory = join(root, "listed");
    await mkdir(join(directory, "b"), { recursive: true });
    const names = ["Z.md", "_x.md", "a.md", join("b", "c.md")];
    for (const name of [...names].reverse()) await writeFile(join(directory, name), "example");
    expect(await listFiles(directory)).toEqual(names);
  });
});
