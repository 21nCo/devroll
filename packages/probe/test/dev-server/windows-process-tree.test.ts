import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { processIdentityStatus, startedProcessBirthSignature } from '@devroll/dev/processes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DevServerManager } from '../../src/dev-server/dev-server-manager.js';
import { stopRecordedDevServer } from '../../src/dev-server/process-ownership.js';
import { ArtifactStore } from '../../src/storage/index.js';
import { gone } from './process-gone.js';

const server = `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
createServer((_request, response) => response.end('ready')).listen(0, '127.0.0.1', function () {
  writeFileSync('pids.json', JSON.stringify([process.pid, helper.pid]));
  console.log('Local: http://127.0.0.1:' + this.address().port);
});`;

describe.runIf(process.platform === 'win32')('a dev server and the processes it started on Windows', () => {
  let root: string;
  let manager: DevServerManager;
  let pids: number[];
  let started: Array<{ pid: number; birth: string | undefined }> = [];

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'probe-windows-tree-'));
    await writeFile(path.join(root, 'server.mjs'), server);
    manager = new DevServerManager({ repoRoot: root, artifactStore: new ArtifactStore({ repoRoot: root }), shutdownTimeoutMs: 10_000 });
    await manager.startSession({
      sessionId: 'session', runId: 'run', mode: 'mixed', browser: 'chromium',
      deterministic: {
        enabled: true, viewport: { width: 1440, height: 900 }, locale: 'en-US', timezone: 'UTC',
        colorScheme: 'light', reducedMotion: 'reduce', animationPolicy: 'freeze', networkIdleMs: 10,
      },
      devServer: { mode: 'spawn', name: 'web', command: `"${process.execPath}" server.mjs`, cwd: '.', url: 'http://127.0.0.1:1', readyPattern: 'Local: (https?://\\S+)', timeoutMs: 30_000, envAllowlist: [] },
    });
    pids = JSON.parse(await readFile(path.join(root, 'pids.json'), 'utf8'));
    started = await Promise.all(pids.map(async pid => ({ pid, birth: await startedProcessBirthSignature(pid) })));
    expect(pids.map(pid => gone(pid))).toEqual([false, false]);
    expect(started.map(({ birth }) => typeof birth)).toEqual(['string', 'string']);
  });
  afterEach(async () => {
    for (const { pid, birth } of started.splice(0)) if (birth && await processIdentityStatus(pid, birth) === 'running') process.kill(pid);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const allGone = () => vi.waitFor(() => expect(pids.map(pid => gone(pid))).toEqual([true, true]), { timeout: 5_000 });

  it('ends all of them when the session stops', async () => {
    await manager.stopSession('session');
    await allGone();
  });

  it('ends all of them from the recorded process alone', async () => {
    const { devServer } = JSON.parse(await readFile(path.join(root, '.artifacts/runs/run/session.json'), 'utf8'));
    await stopRecordedDevServer(devServer.pid, devServer.birthSignature, 10_000);
    await allGone();
  });
});
