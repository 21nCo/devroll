import type { ScreenshotRequest } from "@designplane/core";

export const INSTALL_BROWSER_HINT = "npx playwright-core install chromium";

export interface ScreenshotInput {
  /** Origin of the project dev server. */
  readonly origin: string;
  readonly urlPath: string;
  readonly variants: Readonly<Record<string, string>>;
  readonly widths: readonly number[];
  readonly fullPage: boolean;
}

export interface ScreenshotResult {
  readonly shots: { width: number; pngBase64: string }[];
  /** Why there are no shots, in words an agent can act on; null when the shots were taken. */
  readonly unavailableReason: string | null;
}

export interface ScreenshotProvider {
  capture(input: ScreenshotInput): Promise<ScreenshotResult>;
  close(): Promise<void>;
}

/** The URL a headless browser opens for a tile: every slot named, and marked as a Designplane page. */
export function tileUrl(origin: string, urlPath: string, variants: Readonly<Record<string, string>> = {}): string {
  const url = new URL(urlPath, origin);
  // `//host`, `/\\host` and the like name another host, which this browser must not open for anyone.
  if (url.origin !== new URL(origin).origin) throw new Error("The path leads away from the dev server");
  const selection = Object.entries(variants).map(([slot, variant]) => `${slot}:${variant}`).join(",");
  if (selection) url.searchParams.set("iterbar", selection);
  url.searchParams.set("designplane", "1");
  return url.href;
}

/** The parts of playwright-core this provider uses. */
interface BrowserPage {
  goto(url: string, options: { waitUntil: "networkidle"; timeout: number }): Promise<unknown>;
  /** Where the page is now, after any redirect. */
  url(): string;
  evaluate(expression: string): Promise<unknown>;
  screenshot(options: { fullPage: boolean; type: "png"; clip?: { x: number; y: number; width: number; height: number } }): Promise<Uint8Array>;
}
interface BrowserContext {
  newPage(): Promise<BrowserPage>;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: { viewport: { width: number; height: number }; deviceScaleFactor: number }): Promise<BrowserContext>;
  close(): Promise<void>;
  isConnected(): boolean;
}
export interface BrowserDriver {
  readonly chromium: { launch(options: { headless: true }): Promise<Browser> };
}

export interface PlaywrightProviderOptions {
  /** Loads the driver; defaults to importing `playwright-core`, an optional dependency. */
  readonly load?: () => Promise<BrowserDriver>;
  /** How long the browser stays open after a capture. Defaults to 60 seconds. */
  readonly idleMs?: number;
  readonly navigationTimeoutMs?: number;
}

const VIEWPORT_HEIGHT = 900;
const MAX_FRAME_HEIGHT = 16_000;
/**
 * Run in the page before it is drawn. The headless page is opened top-level, where the Iterbar dev bar mounts; it
 * is not part of the design and its own styles keep it shown, so it is taken out. Answers with the height of a
 * frame's content, or null for a page of the app.
 */
export const PREPARE_PAGE = `(async () => {
  await document.fonts.ready;
  for (const bar of document.querySelectorAll("iterbar-bar")) bar.remove();
  const frame = document.getElementById("designplane-frame");
  return frame ? Math.ceil(frame.getBoundingClientRect().height) : null;
})()`;
const DRIVER = "playwright-core";

async function loadDriver(): Promise<BrowserDriver> {
  // A variable specifier: the package is optional, so nothing may resolve it at build time.
  const module = (await import(DRIVER)) as BrowserDriver & { default?: BrowserDriver };
  return module.chromium ? module : (module.default as BrowserDriver);
}

function unavailable(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || /Cannot find (package|module)/.test(message)) {
    return `Screenshots need the optional package playwright-core, which is not installed. Install it next to Designplane (npm install -D playwright-core), then run: ${INSTALL_BROWSER_HINT}`;
  }
  if (/Executable doesn't exist|browserType\.launch|install/i.test(message)) {
    return `No headless Chromium is installed for screenshots. Run: ${INSTALL_BROWSER_HINT}`;
  }
  return `The headless browser could not start: ${message.split("\n")[0]}`;
}

/**
 * Screenshots from headless Chromium through playwright-core. It uses the browser playwright-core installs, never
 * the user's own Chrome. One browser stays open between captures and closes after `idleMs` without one.
 */
export function createPlaywrightProvider(options: PlaywrightProviderOptions = {}): ScreenshotProvider {
  const idleMs = options.idleMs ?? 60_000;
  const navigationTimeoutMs = options.navigationTimeoutMs ?? 30_000;
  let browser: Promise<Browser> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let active = 0;

  async function closeBrowser(): Promise<void> {
    clearTimeout(idle);
    const current = browser;
    browser = undefined;
    await current?.then((instance) => instance.close()).catch(() => undefined);
  }

  async function open(): Promise<Browser> {
    const known = browser;
    const current = await known?.catch(() => undefined);
    if (current?.isConnected()) return current;
    // Another capture may have started one meanwhile.
    if (browser && browser !== known) return browser;
    browser = (options.load ?? loadDriver)().then((driver) => driver.chromium.launch({ headless: true }));
    return browser;
  }

  async function shot(instance: Browser, input: ScreenshotInput, width: number): Promise<string> {
    const context = await instance.newContext({ viewport: { width, height: VIEWPORT_HEIGHT }, deviceScaleFactor: 1 });
    try {
      const page = await context.newPage();
      await page.goto(tileUrl(input.origin, input.urlPath, input.variants), { waitUntil: "networkidle", timeout: navigationTimeoutMs });
      const frameHeight = await page.evaluate(PREPARE_PAGE);
      const stayed = () => {
        if (new URL(page.url()).origin !== new URL(input.origin).origin) throw new Error("The page led away from the dev server");
      };
      stayed();
      // A frame is drawn at the height of its own content, not padded to the height of the window.
      const clip = input.fullPage && typeof frameHeight === "number" && frameHeight > 0
        ? { clip: { x: 0, y: 0, width, height: Math.min(frameHeight, MAX_FRAME_HEIGHT) } }
        : {};
      const png = await page.screenshot({ fullPage: input.fullPage, type: "png", ...clip });
      // It may have left while the picture was taken.
      stayed();
      return Buffer.from(png).toString("base64");
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  return {
    async capture(input) {
      clearTimeout(idle);
      active += 1;
      try {
        let instance: Browser;
        try {
          instance = await open();
        } catch (error) {
          browser = undefined;
          return { shots: [], unavailableReason: unavailable(error) };
        }
        try {
          const shots: ScreenshotResult["shots"] = [];
          for (const width of input.widths) shots.push({ width, pngBase64: await shot(instance, input, width) });
          return { shots, unavailableReason: null };
        } catch (error) {
          return { shots: [], unavailableReason: `The page could not be captured: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}` };
        }
      } finally {
        active -= 1;
        if (active === 0 && browser) {
          idle = setTimeout(() => void closeBrowser(), idleMs);
          idle.unref();
        }
      }
    },
    close: closeBrowser,
  };
}

/** Widths and flags of a request, with the layout's widths as the default. */
export function screenshotInput(request: ScreenshotRequest, origin: string, urlPath: string, defaultWidths: readonly number[]): ScreenshotInput {
  return { origin, urlPath, variants: request.variants ?? {}, widths: request.widths ?? defaultWidths, fullPage: request.fullPage ?? true };
}
