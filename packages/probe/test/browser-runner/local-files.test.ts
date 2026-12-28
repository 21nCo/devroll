import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { limitLocalFiles } from '../../src/browser-runner/local-files.js';
import { openPage, ProbefnRuntime, startSessionFromConfig, stopSession } from '../../src/mcp-server/server.js';
import { verifyWorkspaceAddress } from '../../src/mcp-server/workspace-address.js';
import { trustConfig } from '../mcp-server/trusted-fixture.js';

let browser: Browser;
let root: string;
let index: string;
let outside: string;

beforeAll(async () => {
  browser = await chromium.launch();
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'devroll-local-files-')));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  outside = pathToFileURL(path.join(root, 'outside.html')).href;
  await writeFile(path.join(root, 'outside.html'), '<p>Outside page</p>');
  await writeFile(path.join(root, 'outside.js'), 'document.title = "Outside script";');
  await writeFile(path.join(workspace, 'next.html'), '<p>Next page</p>');
  await writeFile(path.join(workspace, 'refresh.html'), `<meta http-equiv="refresh" content="0;url=${outside}"><p>Refresh</p>`);
  await writeFile(path.join(workspace, 'index.html'), `<title>Index</title><a id="next" href="next.html">Next</a>
    <a id="outside" href="${outside}">Outside</a><a id="popup" target="_blank" href="${outside}">Popup</a>
    <iframe src="${outside}"></iframe><script src="../outside.js"></script>`);
  index = pathToFileURL(path.join(workspace, 'index.html')).href;
});
afterAll(async () => {
  await browser?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const insideWorkspace = (url: string) => verifyWorkspaceAddress(path.join(root, 'workspace'), url);

async function withPage(use: (page: Page, context: BrowserContext) => Promise<void>) {
  const context = await browser.newContext();
  try { await use(await context.newPage(), context); }
  finally { await context.close(); }
}

const text = (page: Page) => page.locator('body').innerText({ timeout: 1000 }).catch(() => '');

it('loads local files the check accepts and none that links, frames, scripts, popups or refreshes lead to', async () => {
  await withPage(async (page, context) => {
    await limitLocalFiles(context, index, insideWorkspace);
    await page.goto(index);
    expect(await page.title()).toBe('Index');
    expect(page.frames().map(frame => frame.url())).not.toContain(outside);
    await page.click('#next');
    await expect.poll(() => text(page)).toBe('Next page');

    await page.goto(index);
    const failed = page.waitForEvent('requestfailed', request => request.url() === outside && request.isNavigationRequest() && request.frame() === page.mainFrame());
    await page.click('#outside', { noWaitAfter: true });
    await failed;
    expect(await text(page)).not.toContain('Outside page');

    await page.goto(index);
    const opened = context.waitForEvent('page');
    await page.click('#popup');
    const popup = await opened;
    await popup.waitForLoadState().catch(() => undefined);
    expect(popup.url()).not.toBe(outside);
    expect(await text(popup)).not.toContain('Outside page');

    const refreshed = page.waitForEvent('requestfailed', request => request.url() === outside);
    await page.goto(new URL('refresh.html', index).href);
    await refreshed;
    expect(await text(page)).not.toContain('Outside page');
  });
}, 30_000);

it('applies the limit to a local page opened after a web page, once', async () => {
  await withPage(async (page, context) => {
    const route = vi.spyOn(context, 'route');
    await limitLocalFiles(context, 'https://test.local/', insideWorkspace);
    await limitLocalFiles(context, index, undefined);
    expect(route).not.toHaveBeenCalled();
    await limitLocalFiles(context, 'about:blank', insideWorkspace);
    await limitLocalFiles(context, index, insideWorkspace);
    expect(route).toHaveBeenCalledOnce();
    await page.goto(index);
    await expect(page.goto(outside)).rejects.toThrow(/ERR_ACCESS_DENIED/);
  });
});

it('refuses a local page in Firefox, which offers no way to limit it', async () => {
  const route = vi.fn();
  const context = { browser: () => ({ browserType: () => ({ name: () => 'firefox' }) }), route } as unknown as BrowserContext;
  await expect(limitLocalFiles(context, index, insideWorkspace)).rejects.toMatchObject({ code: 'E_CONFIG_INVALID' });
  await expect(limitLocalFiles(context, index, undefined)).resolves.toBeUndefined();
  await expect(limitLocalFiles(context, 'http://test.local/', insideWorkspace)).resolves.toBeUndefined();
});

it('checks an address before it navigates', async () => {
  const route = vi.fn();
  const context = { browser: () => null, route } as unknown as BrowserContext;
  await expect(limitLocalFiles(context, outside, insideWorkspace)).rejects.toMatchObject({ code: 'E_CONFIG_INVALID', message: expect.stringContaining('workspace') });
  await expect(limitLocalFiles(context, `view-source:${index}`, insideWorkspace)).rejects.toMatchObject({
    code: 'E_CONFIG_INVALID', message: 'Agent tools open http, https, file, data and about addresses, not view-source:',
  });
  expect(route).not.toHaveBeenCalled();
  await expect(verifyWorkspaceAddress(root, '/cart')).resolves.toBe('/cart');
  await expect(verifyWorkspaceAddress(root, `${index}?view=1#top`)).resolves.toBe(`${index}?view=1#top`);
});

it('limits an MCP server and leaves plain commands alone', async () => {
  const server = new ProbefnRuntime(path.join(root, 'workspace'));
  await expect(server.verifyNavigationUrl(outside)).rejects.toMatchObject({ code: 'E_CONFIG_INVALID' });
  await expect(server.localFileCheck()!(outside)).rejects.toMatchObject({ code: 'E_CONFIG_INVALID' });
  await expect(server.localFileCheck()!(index)).resolves.toBe(index);
  const commandLine = new ProbefnRuntime(path.join(root, 'workspace'), undefined, { configuration: 'command-line' });
  await expect(commandLine.verifyNavigationUrl(outside)).resolves.toBe(outside);
  expect(commandLine.localFileCheck()).toBeUndefined();
});

it.each(['link', 'frame'])('never reaches a local file from a web page through a %s, without the limit', async kind => {
  const server = createServer((_request, response) => response.setHeader('Content-Type', 'text/html').end(`<a id="a" href="${outside}">Outside</a>${kind === 'frame' ? `<iframe src="${outside}"></iframe>` : ''}`));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await withPage(async page => {
      const refused = page.waitForEvent('console', message => message.text().includes('Not allowed to load local resource'));
      await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      if (kind === 'link') await page.click('#a', { noWaitAfter: true });
      await refused;
      expect(page.frames().map(frame => frame.url())).not.toContain(outside);
    });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

it('keeps a usable address when the page refreshes to a file outside the workspace', async () => {
  const workspace = path.join(root, 'workspace');
  await writeFile(path.join(workspace, 'config.mjs'), `export default ${JSON.stringify({
    devServers: { app: { mode: 'attach', name: 'app', url: 'data:text/html,start' } }, deterministicDefaults: { networkIdleMs: 500 },
  })}`);
  const server = new ProbefnRuntime(workspace, undefined, { env: await trustConfig(workspace) });
  await startSessionFromConfig(server, { configPath: 'config.mjs', sessionId: 'refresh', runId: 'refresh' });
  try {
    const refresh = new URL('refresh.html', index).href;
    expect(await openPage(server, { sessionId: 'refresh', url: refresh })).toMatchObject({ data: { resolvedUrl: 'chrome-error://chromewebdata/' } });
    expect((await server.resolveSessionContext('refresh')).session.resolvedUrl).toBe(refresh);
    expect(await openPage(server, { sessionId: 'refresh', url: index })).toMatchObject({ data: { resolvedUrl: index } });
  } finally {
    expect(await stopSession(server, 'refresh')).toMatchObject({ ok: true });
  }
}, 30_000);
