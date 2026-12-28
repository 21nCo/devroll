import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createSuccessEnvelope, type JsonObject } from '../../src/contracts/envelopes.js';
import { defineTool, jsonToolSchema, parseToolArgs, ProbefnMcpServer, ProbefnRuntime } from '../../src/mcp-server/index.js';
import { strictObjectSchema } from '../../src/mcp-server/schema.js';

describe('tool schema compatibility', () => {
  const schema = strictObjectSchema({ name: z.string(), count: z.number().int().positive().default(1) });
  it('retains output defaults and strict object validation', () => {
    expect(parseToolArgs(schema, { name: 'test' })).toEqual({ name: 'test', count: 1 });
    expect(() => parseToolArgs(schema, { name: 'test', extra: true })).toThrow();
    expect(() => parseToolArgs(schema, { name: 'test', count: 1.5 })).toThrow();
  });
  it('distinguishes missing from null and never exports invalid raw inputs', () => {
    expect(() => parseToolArgs(schema, {})).toThrow('Missing required field name.');
    for (const input of [{ name: null }, { name: { secret: 'private-token-123' } }]) {
      try {
        parseToolArgs(schema, input);
        throw new Error('Expected rejection');
      } catch (error) {
        expect(error).toMatchObject({ code: 'E_MCP_INVALID_ARGS', retryable: false });
        expect(String(error)).not.toContain('Missing required');
        expect(JSON.stringify(error)).not.toContain('private-token-123');
        expect(JSON.stringify(error)).not.toContain('"input"');
      }
    }
  });
});

it('uses the connection owner and request signal for invalid arguments without executing the tool', async () => {
  const runtime = new ProbefnRuntime(process.cwd());
  const execute = vi.fn(async () => createSuccessEnvelope({ result: 'ok' }));
  const tool = defineTool({
    name: 'probefn_test',
    description: 'Test schema disagreement',
    inputSchema: jsonToolSchema({ required: ['name'], properties: { name: { type: 'string' } } }),
    schema: strictObjectSchema({ name: z.string(), extra: z.boolean().optional() }) as z.ZodType<JsonObject>,
    execute,
  });
  vi.spyOn(runtime, 'listTools').mockReturnValue([tool]);
  const owners = vi.spyOn(runtime, 'withTransport');
  const invalid = vi.spyOn(runtime, 'handleInvalidToolArguments');
  const closed = vi.spyOn(runtime, 'closeTransport');
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const serving = new ProbefnMcpServer(runtime).serveTransport(serverTransport);
  try {
    await client.connect(clientTransport);
    const args = { name: 'test', extra: true };
    const rejected = await client.callTool({ name: tool.name, arguments: args });
    expect(invalid).toHaveBeenCalledWith(tool.name, args, expect.any(AbortSignal));
    expect(rejected).toMatchObject({ isError: true, structuredContent: { ok: false, error: { code: 'E_MCP_INVALID_ARGS' } } });
    expect(execute).not.toHaveBeenCalled();

    const missing = await client.callTool({ name: tool.name, arguments: {} });
    expect(missing).toMatchObject({ isError: true, structuredContent: { error: { message: 'Missing required field name.' } } });

    await expect(client.callTool({ name: tool.name, arguments: { name: 'test' } }))
      .resolves.toMatchObject({ isError: false, structuredContent: { ok: true, data: { result: 'ok' } } });
    expect(execute).toHaveBeenCalledOnce();
    expect(owners).toHaveBeenCalledTimes(3);
    const [owner] = owners.mock.calls[0]!;
    expect(owner.closed).toBe(false);
    expect(owners.mock.calls.every(([connection]) => connection === owner)).toBe(true);
  } finally {
    await client.close();
    await serving;
  }
  expect(closed).toHaveBeenCalledExactlyOnceWith(owners.mock.calls[0]![0]);
  expect(owners.mock.calls[0]![0].closed).toBe(true);
});
