import { expect, it, vi } from "vitest";

import { currentProxyBuild } from "../../src/proxy/bundled/compat.js";

const readPackage = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readFileSync: (file: Parameters<typeof fs.readFileSync>[0], encoding: "utf8") =>
    file instanceof URL && file.href === new URL("../../package.json", import.meta.url).href
      ? readPackage(file, encoding)
      : fs.readFileSync(file, encoding) };
});

it.each(["@devfn/proxy", "@devroll/dev", "@example/other"])("identifies the shared proxy build from %s", (name) => {
  readPackage.mockClear().mockReturnValue(JSON.stringify({ name, version: "0.1.0" }));
  expect(currentProxyBuild()).toEqual(name === "@example/other" ? { protocol: 2, supports: [1, 2] } : { protocol: 2, supports: [1, 2], version: "0.1.0" });
  expect(readPackage).toHaveBeenCalledWith(new URL("../../package.json", import.meta.url), "utf8");
});
