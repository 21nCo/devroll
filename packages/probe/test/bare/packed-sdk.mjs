import assert from 'node:assert/strict';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, validateConfig } from '@devroll/probe/contracts/config';
import { resolveMacosHelperPath } from '@devroll/probe/core';

const root = join(process.cwd(), 'node_modules', '@devroll', 'probe');
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const subpaths = {
  '.': 'core/index',
  './core': 'core/index',
  './contracts': 'contracts/index',
  './contracts/config': 'contracts/config',
  './contracts/envelopes': 'contracts/envelopes',
  './contracts/errors': 'contracts/errors',
  './contracts/flow': 'contracts/flow',
  './contracts/manifests': 'contracts/manifests',
  './storage': 'storage/index',
  './analyzers': 'analyzers/index',
  './browser-runner': 'browser-runner/index',
  './dev-server': 'dev-server/index',
  './mcp-server': 'mcp-server/index',
  './session-reporter': 'session-reporter/index',
  './visual-baselines': 'visual-baselines/index',
  './cli': 'cli/index',
};
assert.deepEqual(manifest.exports, Object.fromEntries(Object.entries(subpaths).map(([subpath, entry]) => [subpath, {
  types: `./dist/${entry}.d.ts`, import: `./dist/${entry}.js`, default: `./dist/${entry}.js`,
}])));
for (const [subpath, entry] of Object.entries(manifest.exports)) {
  assert((await lstat(join(root, entry.types))).isFile(), `${subpath} must include its declarations`);
  await import(subpath === '.' ? manifest.name : manifest.name + subpath.slice(1));
}

await writeFile('devroll.probe.config.ts', 'export default { projectName: "installed-project" };');
assert.equal((await loadConfig('devroll.probe.config.ts', { cwd: process.cwd() })).projectName, 'installed-project');
const parsed = validateConfig({
  deterministicDefaults: { viewport: { width: 800 } },
  devServers: { web: { mode: 'attach', name: ' web ', url: 'http://localhost:3000' } },
});
assert.equal(parsed.deterministicDefaults.viewport.height, 900);
assert.equal(parsed.deterministicDefaults.locale, 'en-US');
assert.equal(parsed.devServers.web.name, 'web');
assert.equal(parsed.devServers.web.timeoutMs, 120000);
assert.throws(() => validateConfig({ storageCaps: { unknown: 1 } }));
assert.throws(() => validateConfig({ devServers: { web: null } }));

if (process.argv.includes('--native')) {
  for (const arch of ['arm64', 'x64']) {
    const helper = join(root, 'macos-helper', arch, 'probefn-macos-helper');
    const stat = await lstat(helper);
    assert(stat.isFile(), `${arch} helper must be an installed regular file`);
    if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o755, `${arch} helper permissions`);
    assert.equal(resolveMacosHelperPath({ platform: 'darwin', arch, override: '' }), helper);
  }
}

console.log('Packed Probe public entries, declarations and config loader passed');
