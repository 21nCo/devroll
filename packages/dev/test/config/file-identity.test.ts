import { describe, expect, it } from "vitest";

import { fileIdentityKey, sameFile } from "../../src/config/file-identity.js";

describe("file identity", () => {
  const byPath = { dev: 0n, ino: 7n }, opened = { dev: 9n, ino: 7n };

  it("reads device 0 as unknown on Windows only", () => {
    expect(sameFile(byPath, opened, "win32")).toBe(true);
    expect(sameFile(opened, byPath, "win32")).toBe(true);
    expect(sameFile({ dev: 3n, ino: 7n }, opened, "win32")).toBe(false);
    expect(sameFile(byPath, { dev: 9n, ino: 8n }, "win32")).toBe(false);
    expect(sameFile(byPath, opened, "linux")).toBe(false);
    expect(sameFile(opened, { ...opened }, "linux")).toBe(true);
  });

  it("tells neighbours apart that one JavaScript number stands for", () => {
    const first = 2n ** 60n, second = first + 1n;
    expect(Number(first)).toBe(Number(second));
    expect(sameFile({ dev: 9n, ino: first }, { dev: 9n, ino: second })).toBe(false);
    expect(sameFile({ dev: 9n, ino: first }, { dev: 9n, ino: first })).toBe(true);
    expect(sameFile({ dev: 9, ino: "0x1000000000000000" }, { dev: 9, ino: "0x1000000000000001" })).toBe(false);
  });

  it("gives one key to a look by path and a look at the open file", () => {
    expect(fileIdentityKey(byPath, "win32")).toBe(fileIdentityKey(opened, "win32"));
    expect(fileIdentityKey(byPath, "linux")).not.toBe(fileIdentityKey(opened, "linux"));
    expect(fileIdentityKey(opened, "darwin")).toBe("9:7");
  });
});
