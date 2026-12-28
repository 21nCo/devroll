import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';

import { configEnvironment, trustConfig } from './trusted-fixture.js';

async function* tcpMessages(socket: AsyncIterable<Buffer>) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of socket) {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const header = /^Content-Length: (\d+)\r\n\r\n/.exec(buffer.toString('latin1'));
      const end = header ? header[0].length + Number(header[1]) : Infinity;
      if (buffer.length < end) break;
      yield buffer.toString('utf8', header![0].length, end);
      buffer = buffer.subarray(end);
    }
  }
}

it.each(['stdio', 'tcp'])('enforces recorded config trust over %s', async transport => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'probe-mcp-config-trust-')));
  const cwd = path.join(temp, 'workspace');
  const env = configEnvironment(cwd);
  const filename = 'probe.config.cjs';
  const evaluated = path.join(cwd, 'evaluated');
  const source = `require("node:fs").appendFileSync(${JSON.stringify(evaluated)}, "loaded\\n"); console.log("config stdout"); module.exports = {};`;
  await mkdir(cwd);
  await writeFile(path.join(cwd, filename), source);
  await writeFile(path.join(temp, filename), source);
  const [entry, ...args] = transport === 'stdio'
    ? ['../../dist/mcp-server/index.js', 'serve', '--stdio']
    : ['../../dist/cli/index.js', 'mcp', 'serve', '--tcp', '0'];
  const child = spawn(process.execPath, [fileURLToPath(new URL(entry!, import.meta.url)), ...args], { cwd, env });
  const finished = once(child, 'close');
  void finished.catch(() => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const watchdog = setTimeout(() => child.kill('SIGTERM'), 15_000);
  let socket: ReturnType<typeof connect> | undefined;
  let lines: ReturnType<typeof createInterface> | undefined;
  try {
    if (transport === 'tcp') {
      const ready = /tcp ready on 127\.0\.0\.1:(\d+)/;
      await vi.waitFor(() => expect(stderr).toMatch(ready), { timeout: 5000 });
      socket = connect(Number(ready.exec(stderr)![1]), '127.0.0.1');
      await once(socket, 'connect');
    }
    const input = socket ?? child.stdin;
    if (!socket) lines = createInterface({ input: child.stdout });
    const reader = socket ? tcpMessages(socket) : lines![Symbol.asyncIterator]();
    let id = 0;
    const send = (message: object) => {
      const body = JSON.stringify({ jsonrpc: '2.0', ...message });
      input.write(socket ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : body + '\n');
    };
    async function request(method: string, params: object) {
      const requestId = ++id;
      send({ id: requestId, method, params });
      const reply = await reader.next();
      expect(reply.done, stderr).toBe(false);
      const payload = JSON.parse(reply.value!);
      expect(payload).toMatchObject({ id: requestId });
      return payload.result;
    }
    const start = (configPath: string) => request('tools/call', {
      name: 'probefn_session_start',
      arguments: { configPath, url: 'data:text/html,test', sessionId: 'test-session', runId: 'test-run' },
    });
    await request('initialize', {
      protocolVersion: '2024-11-05', clientInfo: { name: 'test-client', version: '1.0.0' }, capabilities: {},
    });
    send({ method: 'notifications/initialized' });

    const denied = {
      isError: true, structuredContent: { error: {
        code: 'E_CONFIG_UNTRUSTED',
        message: `Agent tools cannot use ${filename} until you trust it: project configuration can run code on this computer. Review the file, then run in ${cwd}: devroll mcp trust ${filename}`,
      } },
    };
    expect(await start(filename)).toMatchObject(denied);
    await expect(readFile(evaluated)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await start(`../${filename}`)).toMatchObject({
      isError: true, structuredContent: { error: { code: 'E_CONFIG_INVALID', message: 'configPath must stay inside the MCP workspace.' } },
    });
    await expect(readFile(evaluated)).rejects.toMatchObject({ code: 'ENOENT' });

    await trustConfig(cwd, filename);
    expect(await start(filename)).toMatchObject({
      isError: false, structuredContent: { data: { sessionId: 'test-session' } },
    });
    await writeFile(path.join(cwd, filename), source + '\n// edited');
    expect(await start(filename)).toMatchObject(denied);
    expect(await readFile(evaluated, 'utf8')).toBe('loaded\n');
    expect(await request('tools/call', {
      name: 'probefn_session_stop', arguments: { sessionId: 'test-session' },
    })).toMatchObject({ isError: false });
  } finally {
    socket?.destroy();
    child.stdin.end();
    if (transport === 'tcp' && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await finished.catch(() => {});
    clearTimeout(watchdog);
    lines?.close();
    await rm(temp, { recursive: true, force: true });
  }
}, 20_000);
