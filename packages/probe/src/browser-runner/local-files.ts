import type { BrowserContext } from 'playwright';
import { createProbefnError } from '../contracts/errors.js';

/** Resolves for an address the browser may load and rejects for any other. */
export type LocalFileCheck = (url: string) => Promise<unknown>;

const limited = new WeakSet<BrowserContext>();

/**
 * Applies the check to every local file the context loads: pages, frames, popups and what they include. Call it before
 * a navigation. Web pages cannot load local files, so a context that only opens those is left alone and keeps its HTTP
 * cache, which routing turns off.
 */
export async function limitLocalFiles(context: BrowserContext, url: string, check: LocalFileCheck | undefined): Promise<void> {
  const protocol = URL.parse(url)?.protocol;
  if (!check || protocol === 'http:' || protocol === 'https:') return;
  if (protocol === 'file:' && context.browser()?.browserType().name() === 'firefox') {
    throw createProbefnError({ code: 'E_CONFIG_INVALID', message: 'Agent tools open local file pages in Chromium and WebKit only: Playwright cannot limit which files a Firefox page loads.' });
  }
  await check(url);
  if (limited.has(context)) return;
  await context.route(address => address.protocol === 'file:', async route => {
    const allowed = await check(route.request().url()).then(() => true, () => false);
    // The page may close while the check runs.
    await (allowed ? route.fallback() : route.abort('accessdenied')).catch(() => undefined);
  });
  limited.add(context);
}
