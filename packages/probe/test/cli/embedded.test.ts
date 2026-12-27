import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as browserRunner from '../../src/browser-runner/index.js';
import { executeCli } from '../../src/cli/index.js';
import { ProbefnMcpServer, ProbefnRuntime } from '../../src/mcp-server/server.js';

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'probe-embedded-')));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(repoRoot, { recursive: true, force: true });
});

function capture() {
  let text = '';
  const stream = new PassThrough();
  stream.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; });
  return { stream, text: () => text };
}

it('runs the installer from the caller folder and forwards its two output streams', async () => {
  const installer = path.join(repoRoot, 'fake-installer.cjs');
  await writeFile(installer, `
    process.stdout.write(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));
    process.stderr.write('test installer diagnostic');
    process.exitCode = 7;
  `);
  vi.spyOn(browserRunner, 'resolvePlaywrightCli').mockReturnValue(installer);
  const stdout = capture();
  const stderr = capture();

  expect(repoRoot).not.toBe(process.cwd());
  expect(await executeCli(['browsers', 'install', '--dry-run', '--json'], {
    repoRoot, io: { stdout: stdout.stream, stderr: stderr.stream },
  })).toBe(7);
  expect(JSON.parse(stdout.text())).toEqual({ cwd: repoRoot, args: ['install', '--dry-run', 'chromium'] });
  expect(stderr.text()).toBe('test installer diagnostic');
  expect(stdout.stream.writableEnded).toBe(false);
  expect(stderr.stream.writableEnded).toBe(false);
});

it('uses the caller folder and streams for compatibility MCP', async () => {
  const roots = new Set<string>();
  const listTools = ProbefnRuntime.prototype.listTools;
  vi.spyOn(ProbefnRuntime.prototype, 'listTools').mockImplementation(function (this: ProbefnRuntime) {
    roots.add(this.getRepoRoot());
    return listTools.call(this);
  });
  const response = { jsonrpc: '2.0', id: 1, result: {} } as const;
  vi.spyOn(ProbefnMcpServer.prototype, 'serveTransport').mockImplementation(async transport => {
    await transport.send(response);
  });
  const stdout = capture();
  const stderr = capture();

  expect(repoRoot).not.toBe(process.cwd());
  expect(await executeCli(['mcp', 'serve', '--stdio'], {
    repoRoot, io: { stdout: stdout.stream, stderr: stderr.stream },
  })).toBe(0);
  expect([...roots]).toEqual([repoRoot]);
  expect(JSON.parse(stdout.text())).toEqual(response);
  expect(stderr.text()).toContain('devroll probe mcp stdio ready: probefn_session_start');
});

it('starts a plain CLI session from a config without a trust record', async () => {
  const stdout = capture();
  const stderr = capture();
  const evaluated = path.join(repoRoot, 'evaluated');
  const options = {
    repoRoot, env: { XDG_STATE_HOME: path.join(repoRoot, 'state') },
    io: { stdout: stdout.stream, stderr: stderr.stream },
  };
  await writeFile(path.join(repoRoot, 'probe.cjs'),
    `require("node:fs").writeFileSync(${JSON.stringify(evaluated)}, "loaded"); module.exports = {};`);
  const status = await executeCli(['session', 'start', '--config', 'probe.cjs', '--url', 'data:text/html,test', '--json'], options);
  expect(status, stderr.text()).toBe(0);
  const { data } = JSON.parse(stdout.text());
  try {
    expect(await readFile(evaluated, 'utf8')).toBe('loaded');
  } finally {
    await executeCli(['session', 'stop', '--session', data.sessionId], options);
  }
});
