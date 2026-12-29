import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isProbefnError } from '../../src/contracts/errors.js';
import { expectCpuTimeBelow } from '../checkpoints.js';
import { ArtifactStore } from '../../src/storage/artifact-store.js';
import { redactSensitiveData, redactSnapshotText, snapshotAttributeRedactions } from '../../src/storage/redaction.js';

describe('redactSensitiveData', () => {
  it('redacts headers, cookies, bearer tokens, and env-like output', () => {
    const input = {
      headers: {
        authorization: 'Bearer super-secret-token',
        'x-trace-id': 'trace_123',
      },
      cookie: 'session=abc123',
      logLine: `API_KEY=${['sk', 'test', '123456'].join('_')}`,
      nested: {
        message: `Deploy used ${['ghp', 'secretvalue'].join('_')}`,
      },
    };

    expect(redactSensitiveData(input)).toMatchSnapshot();
  });

  it.each([
    ['password=synthetic-password token=synthetic-token', 'password=[REDACTED] token=[REDACTED]'],
    ['Db_PaSsWoRd=synthetic-password api_Key=synthetic-key', 'Db_PaSsWoRd=[REDACTED] api_Key=[REDACTED]'],
    ['cookie=synthetic-cookie app_session_id=synthetic-session client_secret=synthetic-secret', 'cookie=[REDACTED] app_session_id=[REDACTED] client_secret=[REDACTED]'],
    ['authorization: bearer synthetic-token', 'authorization: Bearer [REDACTED]'],
    ['authorization: bEaReR synthetic-token', 'authorization: Bearer [REDACTED]'],
    ['authorization: Bearer synthetic-token==', 'authorization: Bearer [REDACTED]'],
    ['authorization: Bearer synthetic-token-~, next', 'authorization: Bearer [REDACTED], next'],
    ['Used Bearer synthetic-token.', 'Used Bearer [REDACTED].'],
  ])('redacts credential casing in unstructured event text: %s', (line, expected) => {
    const input = { line, message: 'PORT=3100 status=ready trace_id=abc' };
    const result = redactSensitiveData(input);
    expect(result.value).toEqual({ line: expected, message: input.message });
    expect(result.redactionCount).toBe(1);
    expect(result.redactedPaths).toEqual(['line']);
    expect(input.line).toBe(line);
    expect(JSON.stringify(result.value)).not.toContain('synthetic-');
  });

  it.each([
    ['password="synthetic one two" ready', 'password="[REDACTED]" ready'],
    ["token='synthetic one two' ready", "token='[REDACTED]' ready"],
    [String.raw`password="synthetic \"one\" two" ready`, 'password="[REDACTED]" ready'],
    ['authorization="synthetic pair" ready', 'authorization="[REDACTED]" ready'],
    ["proxy_Authorization='synthetic one' ready", "proxy_Authorization='[REDACTED]' ready"],
    ['password="synthetic one"two ready', 'password=[REDACTED] ready'],
    ['password="" ready', 'password=[REDACTED] ready'],
    ['password="synthetic one two', 'password=[REDACTED] one two'],
    [String.raw`password="synthetic one\"`, 'password=[REDACTED] one\\"'],
  ])('redacts a quoted value in event text up to its closing quote: %s', (line, expected) => {
    expect(redactSensitiveData({ line })).toEqual({ value: { line: expected }, redactionCount: 1, redactedPaths: ['line'] });
  });

  const basicPayload = Buffer.from('test-user:test-password').toString('base64');
  const digest = 'Digest username="synthetic-a", realm="synthetic b", response="synthetic-c"';
  it.each([
    [`Authorization: Basic ${basicPayload}, next`, 'Authorization: Basic [REDACTED], next'],
    ['proxy-authorization:basic synthetic!pair next', 'proxy-authorization:basic [REDACTED] next'],
    ['Authorization:\n  Basic synthetic-pair\nhost: test', 'Authorization:\n  Basic [REDACTED]\nhost: test'],
    ['authorization = "Basic synthetic-pair" ready', 'authorization = "Basic [REDACTED]" ready'],
    ['authorization=Basic synthetic-pair, status=200', 'authorization=Basic [REDACTED], status=200'],
    ["-H 'Authorization: Basic synthetic=' https://test.local", "-H 'Authorization: Basic [REDACTED]' https://test.local"],
    ["{ authorization: 'Basic synthetic-pair', ok: true }", "{ authorization: 'Basic [REDACTED]', ok: true }"],
    [JSON.stringify({ authorization: 'Basic synthetic-pair', ok: true }), '{"authorization":"Basic [REDACTED]","ok":true}'],
    [JSON.stringify(JSON.stringify({ authorization: digest, ok: true })), JSON.stringify(JSON.stringify({ authorization: 'Digest [REDACTED]', ok: true }))],
    ['authorization: "Basic synthetic-one synthetic-two', 'authorization: "Basic [REDACTED]'],
    [`Authorization: ${digest}, nc=01 ready`, 'Authorization: Digest [REDACTED] ready'],
    [JSON.stringify({ line: `Authorization: ${digest}`, ok: true }), '{"line":"Authorization: Digest [REDACTED]","ok":true}'],
    ['Authorization: AWS4-HMAC-SHA256 Credential=synthetic-a/b, SignedHeaders=host;date, Signature=synthetic-c', 'Authorization: AWS4-HMAC-SHA256 [REDACTED]'],
    ['Authorization: Token token="synthetic-a", email="synthetic-b" ready', 'Authorization: Token [REDACTED] ready'],
    ['Authorization: Negotiate synthetic-a== ready', 'Authorization: Negotiate [REDACTED] ready'],
    ['authorization: SyntheticScheme synthetic-a ready', 'authorization: [REDACTED] [REDACTED] ready'],
    ['authorization=SyntheticScheme key="synthetic a", sig=synthetic-b ready', 'authorization=[REDACTED] [REDACTED] ready'],
    ['authorization: synthetic-key\nhost: test', 'authorization: [REDACTED]\nhost: test'],
    [`Sent Basic ${basicPayload} now`, 'Sent Basic [REDACTED] now'],
    [`Sent Basic Basic ${basicPayload} now`, 'Sent Basic Basic [REDACTED] now'],
    [`authorization: got Basic Basic ${basicPayload}`, 'authorization: [REDACTED] Basic Basic [REDACTED]'],
    ['authorization=synthetic-one, ready', 'authorization=[REDACTED], ready'],
    ['authorization: synthetic-a Proxy-Authorization: Digest response="synthetic-b"', 'authorization: [REDACTED] Proxy-Authorization: Digest [REDACTED]'],
    ['(authorization: synthetic-a)authorization=Digest a="synthetic-b"', '(authorization: [REDACTED]authorization=Digest [REDACTED]'],
    [`Authorization${' '.repeat(100)}: synthetic-a`, `Authorization${' '.repeat(100)}: [REDACTED]`],
    [JSON.stringify({ authorization: ['synthetic-a', digest], ok: true }), '{"authorization":[REDACTED],"ok":true}'],
    [JSON.stringify({ authorization: { scheme: 'Basic', credentials: 'synthetic-a' }, ok: true }), '{"authorization":[REDACTED],"ok":true}'],
    ['Authorization: Basic "synthetic a" ready', 'Authorization: Basic "[REDACTED]" ready'],
    ['Authorization: SyntheticScheme "synthetic a" ready', 'Authorization: [REDACTED] "[REDACTED]" ready'],
    [`{Authorization: ${digest}}`, '{Authorization: Digest [REDACTED]}'],
    [`Authorization: Digest username*=UTF-8''synthetic-a, opaque=,response = "synthetic-b" ready`, 'Authorization: Digest [REDACTED] ready'],
    [String.raw`Authorization: Digest username="synthetic-a\\", response="synthetic-b" ready`, 'Authorization: Digest [REDACTED] ready'],
    ['authorization: "Digest username=synthetic-a,\n response=synthetic-b" ready', 'authorization: "Digest [REDACTED]" ready'],
    ['authorization: "synthetic-a\nhost: "test"', 'authorization: "[REDACTED]\nhost: "test"'],
  ])('redacts every part of an authorization value in event text: %s', (line, expected) => {
    const { value } = redactSensitiveData({ line });
    expect(value).toEqual({ line: expected });
    expect(JSON.stringify(value)).not.toMatch(/synthetic|dGVz/i);
    expect(redactSensitiveData(value)).toEqual({ value, redactionCount: 0, redactedPaths: [] });
  });

  it.each(['The Basic plan costs 5', 'Basic Overview', 'Authorization is required', 'authorization: ""'])('keeps ordinary event text: %s', line => {
    expect(redactSensitiveData({ line })).toEqual({ value: { line }, redactionCount: 0, redactedPaths: [] });
  });

  it.each(['authorization', 'authorization:"', 'authorization:\\"', 'authorization: Digest a="b", ', "authorization: Digest a='b\", ", 'authorization: ,', 'authorization:\\', 'authorization: [', 'authorization: "\n ', 'Basic '])(
    'redacts 1 MiB of repeated authorization text in under 500 ms of CPU time: %s', text => {
      const line = text.repeat(Math.ceil(1024 * 1024 / text.length));
      const started = process.cpuUsage();
      redactSensitiveData({ line });
      expectCpuTimeBelow(started, 500);
    });

  it('redacts mixed-case credentials throughout nested arrays without retaining regexp state', () => {
    const input = { events: [
      { text: 'Password=synthetic-one' },
      { text: 'password=synthetic-two TOKEN=synthetic-three' },
      { text: 'bearer synthetic-four' },
    ] };
    const expected = { events: [
      { text: 'Password=[REDACTED]' },
      { text: 'password=[REDACTED] TOKEN=[REDACTED]' },
      { text: 'Bearer [REDACTED]' },
    ] };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(redactSensitiveData(input)).toEqual({ value: expected, redactionCount: 3,
        redactedPaths: ['events[0].text', 'events[1].text', 'events[2].text'] });
    }
  });

  it('keeps exact ProbeFn identifiers while still checking their values and surrounding keys', () => {
    const identifiers = {
      sessionId: 'sess_example',
      runId: 'run_example',
      checkpointId: 'chk_example',
      sinkId: 'sink_example',
      profileId: 'profile_example',
    };
    expect(redactSensitiveData({
      runMetadata: identifiers,
      sessionIdentifier: 'test-other-session',
      SessionId: 'test-mixed-case-session',
      user: { sessionId: 'Bearer test-identifier-value' },
    })).toEqual({
      value: {
        runMetadata: identifiers,
        sessionIdentifier: '[REDACTED]',
        SessionId: '[REDACTED]',
        user: { sessionId: 'Bearer [REDACTED]' },
      },
      redactionCount: 3,
      redactedPaths: ['sessionIdentifier', 'SessionId', 'user.sessionId'],
    });
  });

  it('masks application session IDs in caller-supplied data and persisted events', async () => {
    const event = { type: 'custom', payload: { sessionId: 'test-app-session', runId: 'run_example' } };
    const expected = { type: 'custom', payload: { sessionId: '[REDACTED]', runId: 'run_example' } };
    expect(redactSensitiveData(event, { keepProbefnIds: false })).toEqual({
      value: expected, redactionCount: 1, redactedPaths: ['payload.sessionId'],
    });

    const repoRoot = await mkdtemp(path.join(tmpdir(), 'probefn-event-redaction-'));
    try {
      const sink = new ArtifactStore({ repoRoot }).createEventSink('run_example', 'console', 'events');
      await sink.append(event);
      const written = await readFile(path.join(repoRoot, sink.getCurrentRelativePath()), 'utf8');
      expect(JSON.parse(written)).toEqual(expected);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('masks a whole authorization attribute', () => {
    const value = 'Basic test-basic-value';
    expect(snapshotAttributeRedactions('authorization', value)).toEqual([{ start: 0, end: value.length }]);
    expect(snapshotAttributeRedactions('title', value)).toEqual([]);
  });

  it('redacts 1 MiB of adversarial credential text in under 500 ms of CPU time', () => {
    const suffix = '!=API_TOKEN=test-credential';
    const padding = 'token'.repeat(209_710).slice(1);
    const text = padding + suffix;
    expect(Buffer.byteLength(text)).toBe(1024 * 1024);
    const started = process.cpuUsage();
    const result = redactSnapshotText(text);
    expectCpuTimeBelow(started, 500);
    expect(result).toEqual({ value: `${padding}!=API_TOKEN=[REDACTED]`, redactionCount: 1 });
  });

  it('fails safely on circular objects', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    try {
      redactSensitiveData(circular);
      throw new Error('Expected circular redaction to fail.');
    } catch (error) {
      expect(isProbefnError(error)).toBe(true);
      expect(error).toMatchObject({
        code: 'E_REDACTION_FAILURE',
        message: 'Redaction pipeline failed before sensitive data could be persisted safely.',
      });
    }
  });
});
