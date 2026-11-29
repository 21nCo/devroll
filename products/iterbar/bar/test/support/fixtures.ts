import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { test as base, type Page } from "@playwright/test";
import { build } from "esbuild";

export const PAGE_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Iterbar fixture</title></head>
  <body>
    <main id="app">
      <h1 id="page-heading">Fixture page</h1>
      <p id="page-text">Some page text.</p>
      <button id="page-button" type="button">Page button</button>
      <div id="pricing-view"></div>
    </main>
    <script type="module" src="/fixture.js"></script>
  </body>
</html>`;

export interface FixtureServer {
  /** `http://127.0.0.1:<port>`. */
  readonly origin: string;
}

async function bundleFixture(): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("./page-entry.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome120",
    write: false,
    logLevel: "warning",
    // As the package build does: the bar's fonts are bundled as data URLs.
    loader: { ".woff2": "dataurl" },
  });
  return result.outputFiles.map((file) => file.text).join("\n");
}

export interface SlotDefinitionInput {
  readonly slot: string;
  readonly variants: readonly string[];
  readonly defaultVariant: string;
  readonly descriptions?: Readonly<Record<string, string>>;
}

export const test = base.extend<{ openFixture: (path?: string) => Promise<void> }, { fixtureServer: FixtureServer }>({
  // Playwright reads fixture dependencies from the destructuring pattern, so an empty one is required here.
  // eslint-disable-next-line no-empty-pattern
  fixtureServer: [async ({}, use) => {
    const script = await bundleFixture();
    const server: Server = createServer((request, response) => {
      const path = (request.url ?? "/").split("?")[0];
      if (path === "/fixture.js") {
        response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        response.end(script);
        return;
      }
      if (path === "/favicon.ico") {
        response.writeHead(204).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(PAGE_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await use({ origin: `http://127.0.0.1:${port}` });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }, { scope: "worker" }],

  openFixture: async ({ page, fixtureServer }, use) => {
    await use(async (path = "/") => {
      await page.goto(`${fixtureServer.origin}${path}`);
      await page.waitForFunction(() => window.fixture !== undefined);
    });
  },
});

export { expect } from "@playwright/test";

/** Registers slots in the page's shared registry, which installs `window.__ITERBAR__`. */
export async function registerSlots(page: Page, slots: readonly SlotDefinitionInput[]): Promise<void> {
  await page.evaluate((definitions) => {
    const registry = window.fixture.getVariantsRegistry();
    for (const definition of definitions) registry.register(definition);
  }, slots);
}

/**
 * Mounts the bar with an optional daemon configuration. It expands the toolbar, so its controls can be clicked, unless
 * `expanded` is `false`: then the toolbar is left as it is (collapsed for a new bar, which shows only its logo).
 */
export async function mountBar(
  page: Page, options: { daemonUrl?: string; token?: string; project?: string; expanded?: boolean; evidence?: boolean } = {},
): Promise<void> {
  // Evidence is off unless a test asks for it: attaching it holds each send for the window's last 5 s.
  const { expanded = true, evidence = false, ...rest } = options;
  const config = { ...rest, evidence };
  await page.evaluate(({ config, expanded }) => {
    const bar = window.fixture.mountIterbarBar(config);
    if (expanded) bar.expanded = true;
  }, { config, expanded });
}

/**
 * Opens the toolbar's `inbox`, `drafts`, `variants` or `settings` panel, unless it is already open. Inbox and drafts
 * share the Inbox button and sheet; the sheet's tabs switch between them.
 */
export async function openPanel(page: Page, panel: "inbox" | "drafts" | "variants" | "settings"): Promise<void> {
  const toggle = panel === "drafts" ? "inbox" : panel;
  const button = page.locator(`iterbar-bar [data-role=${toggle}-toggle]`);
  // Collapsed, the toolbar shows only its logo; clicking it expands the toolbar.
  if (!(await button.isVisible())) await page.locator("iterbar-bar [data-role=logo]").click();
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
  if (panel === "inbox" || panel === "drafts") {
    const tab = page.locator(`iterbar-bar [data-role=${panel}-tab]`);
    if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
  }
  await page.mouse.move(0, 0);
}

/** A locator inside the bar's shadow root (Playwright's CSS engine pierces open shadow roots). */
export function inBar(page: Page, selector: string) {
  return page.locator(`iterbar-bar ${selector}`);
}

export const PRICING = { slot: "pricing", variants: ["v1", "v2", "v3"], defaultVariant: "v1" } as const;
export const HERO = { slot: "hero", variants: ["a", "b"], defaultVariant: "a" } as const;
