import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

assert.equal(process.argv.length, 3, 'Usage: node installed-cli-consumer.mjs <installed-consumer-directory>');
const consumer = await realpath(resolve(process.argv[2]));
const fromConsumer = createRequire(join(consumer, 'package.json'));
const cliRoot = join(consumer, 'node_modules', '@devroll', 'cli');
const manifestPath = fromConsumer.resolve('@devroll/cli/package.json');
assert.equal(manifestPath, join(cliRoot, 'package.json'));
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
assert.deepEqual(manifest.bin, { devroll: './dist/bin.js', devfn: './dist/devfn.js' });
for (const entry of Object.values(manifest.bin)) {
  assert.match(await readFile(join(cliRoot, entry), 'utf8'), /^#!\/usr\/bin\/env node\r?\n/);
}
const bin = join(cliRoot, manifest.bin.devroll);
const binLink = join(consumer, 'node_modules', '.bin', 'devroll');
const windows = process.platform === 'win32';
if (windows) await access(`${binLink}.cmd`);
else assert.equal(await realpath(binLink), bin);

const fromProbe = createRequire(fromConsumer.resolve('@devroll/probe/mcp-server'));
const { Client } = fromProbe('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = fromProbe('@modelcontextprotocol/sdk/client/stdio.js');
const importProbe = subpath => import(pathToFileURL(fromConsumer.resolve(`@devroll/probe/${subpath}`)).href);
const { SessionManager } = await importProbe('core');
const { createRunManifest } = await importProbe('contracts');
const { ArtifactStore } = await importProbe('storage');

const project = await mkdtemp(join(consumer, 'probe-cli-project-'));
const command = windows ? process.execPath : binLink;
const prefix = windows ? [bin, 'probe'] : ['probe'];
const env = {
  ...process.env,
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
  NODE_PATH: '',
  NODE_OPTIONS: '',
  PLAYWRIGHT_BROWSERS_PATH: join(project, 'browsers'),
  PLAYWRIGHT_DOWNLOAD_HOST: 'http://127.0.0.1:0',
  PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST: 'http://127.0.0.1:0',
};
delete env.DEVROLL_LAUNCHER_CWD;
delete env.DEVROLL_LAUNCHER_VERSION;
function probe(args, status = 0) {
  const result = spawnSync(command, [...prefix, ...args], { cwd: project, encoding: 'utf8', timeout: 15_000, env });
  if (result.error) throw result.error;
  assert.equal(result.status, status, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result;
}

try {
  const help = probe(['--help']);
  assert.match(help.stdout, /Usage: devroll probe <command>/);
  assert.match(help.stdout, /devroll probe browsers install/);
  assert.match(probe(['browsers', 'install', 'netscape'], 2).stderr, /Unknown browser netscape/);
  assert.match(probe(['browsers', 'install', '--force'], 2).stderr, /Unknown option --force/);
  assert.match(probe(['browsers', 'install', '--dry-run', 'chromium']).stdout, /Install location:/);
  assert.deepEqual(JSON.parse(probe(['session', 'list', '--json']).stdout), {
    ok: true, schemaVersion: '1.0', data: { sessions: [] }, warnings: [],
  });

  const sessionId = 'installed';
  const runId = 'installed_run';
  const deterministic = {
    enabled: true, viewport: { width: 1280, height: 720 }, locale: 'en-US', timezone: 'UTC',
    colorScheme: 'light', reducedMotion: 'reduce', animationPolicy: 'freeze', networkIdleMs: 0,
  };
  const artifactStore = new ArtifactStore({ repoRoot: project, artifactRoot: '.artifacts' });
  const sessions = new SessionManager({ repoRoot: project, artifactStore });
  const paths = artifactStore.getRunPaths(runId);
  const startedAt = new Date().toISOString();
  const record = { sessionId, runId, mode: 'debug', browser: 'chromium', artifactRoot: paths.runRoot, startedAt, deterministic };
  await artifactStore.writeRunManifest(runId, createRunManifest({ ...record, status: 'running' }));
  const initialized = await sessions.initialize({
    ...record, manifestPath: paths.sessionManifestPath, resolvedUrl: 'http://127.0.0.1/',
    artifacts: {
      tracePath: null,
      consoleSinkPath: posix.join(paths.eventRoot, 'console.ndjson'),
      pageErrorSinkPath: posix.join(paths.eventRoot, 'page-errors.ndjson'),
      networkSinkPath: posix.join(paths.eventRoot, 'network.ndjson'),
    },
  });
  assert.equal(initialized.status, 'starting');
  assert.equal((await sessions.read(sessionId)).sessionId, sessionId);

  const report = JSON.parse(probe(['report', 'export', '--session', sessionId, '--format', 'json', '--artifact-only', '--json']).stdout);
  assert.equal(report.ok, true);
  assert.equal(report.data.reportPath, '.artifacts/runs/installed_run/report.json');
  assert.equal(JSON.parse(await readFile(join(project, report.data.reportPath), 'utf8')).schemaVersion, '1.0');

  const transport = new StdioClientTransport({ command, args: [...prefix, 'mcp', 'serve', '--stdio'], cwd: project, env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk; });
  const client = new Client({ name: 'installed-probe-consumer', version: '1.0.0' });
  const request = { timeout: 15_000 };
  try {
    await client.connect(transport, request);
    const { tools } = await client.listTools(undefined, request);
    assert.equal(tools.length, 16);
    assert(tools.every(tool => tool.name.startsWith('probefn_')));
    assert(tools.some(tool => tool.name === 'probefn_session_start'));

    const callReport = args => client.callTool({ name: 'probefn_report_export', arguments: args }, undefined, request);
    const missing = await callReport({});
    assert.equal(missing.isError, true);
    assert.equal(missing.structuredContent.error.code, 'E_MCP_INVALID_ARGS');
    assert.equal(missing.structuredContent.error.message, 'Missing required field sessionId.');
    const malformed = await callReport({ sessionId: { secret: 'test-private-input' } });
    assert.equal(malformed.isError, true);
    assert(!JSON.stringify(malformed).includes('test-private-input'));
    assert(!malformed.structuredContent.error.message.includes('Missing required'));

    const result = await callReport({ sessionId, format: 'json', artifactOnly: true });
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.data.reportPath, report.data.reportPath);
  } finally {
    try { await client.close(); }
    finally { await transport.close(); }
  }
  assert.match(stderr, /stdio ready/);
  for (const misplaced of ['node_modules/.artifacts', 'node_modules/@devroll/.artifacts', 'node_modules/@devroll/probe/.artifacts']) {
    await assert.rejects(access(join(consumer, misplaced)), { code: 'ENOENT' });
  }
  console.log('Installed devroll probe help, installer dry run, persisted report and compatibility MCP passed');
} finally {
  await rm(project, { recursive: true, force: true });
}
