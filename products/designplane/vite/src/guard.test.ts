import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dataGuard, isDataFile, isDataRequest } from "./guard.js";

describe("isDataRequest", () => {
  it("finds the data directory in a URL, however it is written", () => {
    for (const url of [
      "/.designplane/daemon.json",
      "/.designplane",
      "/app/.designplane/daemon.json?raw",
      "/@fs/home/dev/project/.designplane/daemon.json",
      "/.DesignPlane/daemon.json",
      "/%2Edesignplane/daemon.json",
      "/%252Edesignplane/daemon.json",
      "/.designplane%2Fdaemon.json",
      "/x/..%5C.designplane%5Cdaemon.json",
      "/.designplane./daemon.json",
      "/.designplane%20/daemon.json",
      "/.designplane::$INDEX_ALLOCATION/daemon.json",
      "/.designplane/%E0%A4%A",
    ]) expect(isDataRequest(url), url).toBe(true);
  });

  it("leaves the plugin's own routes and other paths alone", () => {
    for (const url of [
      "/", "/src/main.ts", "/__designplane/frames.json", "/__designplane/frame/landing/hero", "/designplane/readme.md",
      "/docs/.designplane-notes.md", "/search?q=.designplane/daemon.json",
    ]) expect(isDataRequest(url), url).toBe(false);
  });
});

describe("dataGuard", () => {
  let root: string;
  let dataDirectory: string;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "designplane-guard-")));
    dataDirectory = join(root, ".designplane");
    await mkdir(dataDirectory);
    await mkdir(join(root, "src"));
    await writeFile(join(dataDirectory, "daemon.json"), "{}");
    await writeFile(join(root, "src", "main.ts"), "export {};\n");
    await symlink(dataDirectory, join(root, "alias"), "dir");
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Resolves to `"next"` when the guard passed the request on, or to the status it answered with. */
  async function guarded(url: string, base = "/"): Promise<"next" | number> {
    const guard = dataGuard({ root, base, publicDir: join(root, "public"), dataDirectory });
    const outcome = vi.fn<(result: "next" | number) => void>();
    const response = { writeHead: (status: number) => outcome(status), end: () => undefined } as unknown as ServerResponse;
    guard({ url } as IncomingMessage, response, () => outcome("next"));
    await vi.waitFor(() => expect(outcome).toHaveBeenCalled());
    return outcome.mock.calls[0]![0];
  }

  it("refuses the data directory by name", async () => {
    expect(await guarded("/.designplane/daemon.json")).toBe(404);
    expect(await guarded("/app/.designplane/daemon.json?raw", "/app/")).toBe(404);
  });

  it.skipIf(process.platform === "win32")("refuses a link to the data directory under another name", async () => {
    expect(await guarded("/alias/daemon.json")).toBe(404);
    expect(await guarded("/alias/daemon.json?import&raw")).toBe(404);
    expect(await guarded(`/@fs${root}/alias/daemon.json`)).toBe(404);
    expect(await guarded("/app/alias/daemon.json", "/app/")).toBe(404);
    expect(await isDataFile(join(root, "alias", "not-written-yet.json"), dataDirectory)).toBe(true);
  });

  it("passes every other request on", async () => {
    expect(await guarded("/src/main.ts")).toBe("next");
    expect(await guarded("/missing/file.ts")).toBe("next");
    expect(await guarded(`/@fs${root}/src/main.ts`)).toBe("next");
    expect(await guarded("/__designplane/frame/landing/hero")).toBe("next");
    expect(await isDataFile("\0virtual:designplane/frame/landing/hero", dataDirectory)).toBe(false);
    expect(await isDataFile("src/main.ts", dataDirectory)).toBe(false);
  });
});
