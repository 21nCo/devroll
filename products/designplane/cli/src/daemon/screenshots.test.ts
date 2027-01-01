import type { Frame } from "@designplane/core";
import { describe, expect, it } from "vitest";
import { frameDiagnostics, frameModuleUrl } from "./diagnostics.js";
import { createPlaywrightProvider, INSTALL_BROWSER_HINT, PREPARE_PAGE, tileUrl, type BrowserDriver } from "./screenshots.js";

const INPUT = { origin: "http://localhost:5173", urlPath: "/__designplane/frame/landing/hero", variants: { hero: "bold" }, widths: [390, 1440], fullPage: true };

/** A driver that records what a browser would be asked to do. */
function fakeDriver(log: string[], endsAt?: string, leavesFor?: string): BrowserDriver {
  let connected = false;
  let address = "";
  return {
    chromium: {
      launch(options) {
        log.push(`launch ${JSON.stringify(options)}`);
        connected = true;
        return Promise.resolve({
          isConnected: () => connected,
          close() {
            connected = false;
            log.push("close browser");
            return Promise.resolve();
          },
          newContext({ viewport }) {
            return Promise.resolve({
              close: () => Promise.resolve(),
              newPage: () => Promise.resolve({
                goto: (url: string) => {
                  address = endsAt ?? url;
                  return Promise.resolve(log.push(`goto ${viewport.width} ${url}`));
                },
                url: () => address,
                evaluate: (script: string) => {
                  log.push(`evaluate ${script}`);
                  return Promise.resolve(320);
                },
                screenshot: ({ clip }: { clip?: { height: number } }) => {
                  if (leavesFor) address = leavesFor;
                  log.push(`clip ${clip?.height}`);
                  return Promise.resolve(new TextEncoder().encode(`shot-${viewport.width}`));
                },
              }),
            });
          },
        });
      },
    },
  };
}

describe("tile URLs", () => {
  it("name every chosen variant and mark the page as Designplane's", () => {
    expect(tileUrl("http://localhost:5173", "/__designplane/frame/landing/hero")).toBe("http://localhost:5173/__designplane/frame/landing/hero?designplane=1");
    expect(new URL(tileUrl("http://localhost:5173", "/pricing", { hero: "bold", cta: "big" })).searchParams.get("iterbar")).toBe("hero:bold,cta:big");
  });
});

describe("tile URLs that leave the dev server", () => {
  it("are refused, however the other host is written", () => {
    for (const path of ["//other.example/x", "/\\other.example/x", "/\t/other.example/x", "https://other.example/"]) {
      expect(() => tileUrl("http://localhost:5173", path), path).toThrow(/dev server/);
    }
  });
});

describe("the headless screenshot provider", () => {
  it("takes no picture of another site a page of the project leads to", async () => {
    const provider = createPlaywrightProvider({ load: () => Promise.resolve(fakeDriver([], "http://localhost:9000/admin")) });
    const result = await provider.capture(INPUT);
    expect(result.shots).toEqual([]);
    expect(result.unavailableReason).toMatch(/led away from the dev server/);
    await provider.close();
  });

  it("gives no picture of a page that leaves the dev server while the picture is taken", async () => {
    const provider = createPlaywrightProvider({ load: () => Promise.resolve(fakeDriver([], undefined, "http://localhost:9000/admin")) });
    const result = await provider.capture(INPUT);
    expect(result.shots).toEqual([]);
    expect(result.unavailableReason).toMatch(/led away from the dev server/);
    await provider.close();
  });

  it("launches one browser for captures that start at the same moment", async () => {
    const log: string[] = [];
    const provider = createPlaywrightProvider({ load: () => Promise.resolve(fakeDriver(log)) });
    await Promise.all([provider.capture(INPUT), provider.capture(INPUT)]);
    expect(log.filter((line) => line.startsWith("launch"))).toHaveLength(1);
    await provider.close();
  });

  it("captures each width in one headless browser, hides the dev bar and reuses the browser", async () => {
    const log: string[] = [];
    const provider = createPlaywrightProvider({ load: () => Promise.resolve(fakeDriver(log)) });
    const result = await provider.capture(INPUT);
    expect(result.unavailableReason).toBeNull();
    expect(result.shots).toEqual([
      { width: 390, pngBase64: Buffer.from("shot-390").toString("base64") },
      { width: 1440, pngBase64: Buffer.from("shot-1440").toString("base64") },
    ]);
    await provider.capture({ ...INPUT, widths: [768] });
    expect(log.filter((line) => line.startsWith("launch"))).toEqual(["launch {\"headless\":true}"]);
    expect(log.filter((line) => line.startsWith("goto"))).toHaveLength(3);
    expect(log[1]).toBe(`goto 390 ${tileUrl(INPUT.origin, INPUT.urlPath, INPUT.variants)}`);
    expect(log[2]).toBe(`evaluate ${PREPARE_PAGE}`);
    // A frame is drawn at the height of its content.
    expect(log[3]).toBe("clip 320");
    await provider.close();
    expect(log.at(-1)).toBe("close browser");
  });

  it("closes the browser after it has been idle", async () => {
    const log: string[] = [];
    const provider = createPlaywrightProvider({ load: () => Promise.resolve(fakeDriver(log)), idleMs: 5 });
    await provider.capture(INPUT);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(log.at(-1)).toBe("close browser");
  });

  it("says how to install what is missing instead of failing", async () => {
    const missingPackage = createPlaywrightProvider({
      load: () => Promise.reject(Object.assign(new Error("Cannot find package 'playwright-core'"), { code: "ERR_MODULE_NOT_FOUND" })),
    });
    const first = await missingPackage.capture(INPUT);
    expect(first.shots).toEqual([]);
    expect(first.unavailableReason).toContain("playwright-core");
    expect(first.unavailableReason).toContain(INSTALL_BROWSER_HINT);

    const missingBrowser = createPlaywrightProvider({
      load: () => Promise.resolve({ chromium: { launch: () => Promise.reject(new Error("browserType.launch: Executable doesn't exist at /cache/chromium")) } }),
    });
    expect((await missingBrowser.capture(INPUT)).unavailableReason).toBe(`No headless Chromium is installed for screenshots. Run: ${INSTALL_BROWSER_HINT}`);
    expect(INSTALL_BROWSER_HINT).toBe("npx playwright-core install chromium");
  });
});

describe("diagnostics for a written frame", () => {
  const frame = {
    id: "landing/hero", screen: "landing", name: "hero", framework: "svelte",
    filePath: "src/design/landing/hero.frame.svelte", urlPath: "/__designplane/frame/landing/hero", warnings: [],
  } satisfies Frame;
  const answering = (status: number, body: string, seen: string[] = []): typeof fetch => (url) => {
    seen.push(String(url));
    return Promise.resolve(new Response(body, { status }));
  };

  it("has none without a dev server and for a module that compiles", async () => {
    expect(await frameDiagnostics(frame, null)).toEqual([]);
    const seen: string[] = [];
    expect(await frameDiagnostics(frame, "http://localhost:5173", { fetch: answering(200, "export default {}", seen) })).toEqual([]);
    expect(seen).toEqual(["http://localhost:5173/src/design/landing/hero.frame.svelte"]);
  });

  it("reports a compile error and a dev server that does not answer", async () => {
    expect(await frameDiagnostics(frame, "http://localhost:5173", { fetch: answering(500, "Unexpected token") })).toMatchObject([{ severity: "error", filePath: frame.filePath }]);
    const silent: typeof fetch = () => Promise.reject(new Error("refused"));
    expect(await frameDiagnostics(frame, "http://localhost:5173", { fetch: silent })).toMatchObject([{ severity: "warning" }]);
  });

  it("asks for the module below the dev server's base path", async () => {
    const seen: string[] = [];
    const compiles = answering(200, "export default {}", seen);
    await frameDiagnostics(frame, "http://localhost:5173", { fetch: compiles, base: "/app/" });
    await frameDiagnostics(frame, "http://localhost:5173", { fetch: compiles, base: "/docs/v2" });
    await frameDiagnostics(frame, "http://localhost:5173", { fetch: compiles, base: "/" });
    expect(seen).toEqual([
      "http://localhost:5173/app/src/design/landing/hero.frame.svelte",
      "http://localhost:5173/docs/v2/src/design/landing/hero.frame.svelte",
      "http://localhost:5173/src/design/landing/hero.frame.svelte",
    ]);
    // The compile error of a dev server with a base is found there, not in the 404 its root answers.
    const based: typeof fetch = (url) => Promise.resolve(String(url).includes("/app/") ? new Response("Unexpected token", { status: 500 }) : new Response("Not found", { status: 404 }));
    expect(await frameDiagnostics(frame, "http://localhost:5173", { fetch: based, base: "/app/" })).toMatchObject([{ severity: "error", message: "Unexpected token" }]);
    expect(frameModuleUrl(frame, "http://localhost:5173", "/app/").origin).toBe("http://localhost:5173");
  });
});
