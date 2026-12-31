import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import { isProbefnError } from '../../src/contracts/errors.js';
import { expectCpuTimeBelow } from '../checkpoints.js';
import { ArtifactStore } from '../../src/storage/artifact-store.js';
import { redactKnownCredentials, redactSensitiveData, redactSnapshotText, snapshotAttributeRedactions } from '../../src/storage/redaction.js';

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
    ['Used bearer synthetic-token now', 'Used Bearer [REDACTED] now'],
    ['Used bEaReR synthetic-token now', 'Used Bearer [REDACTED] now'],
    ['Used Bearer synthetic-token== now', 'Used Bearer [REDACTED] now'],
    ['Used Bearer synthetic-token-~, next', 'Used Bearer [REDACTED] next'],
    ['Used Bearer 1|synthetic-token now', 'Used Bearer [REDACTED] now'],
    ['Used Bearer id:synthetic-token now', 'Used Bearer [REDACTED] now'],
    ['Used Bearer bearer synthetic-token now', 'Used Bearer [REDACTED] [REDACTED] now'],
    ['{"header":"Bearer synthetic-token","ok":true}', '{"header":"Bearer [REDACTED]","ok":true}'],
    ['Used Bearer synthetic-token.', 'Used Bearer [REDACTED]'],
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
    ['password="synthetic one"two ready', 'password=[REDACTED] ready'],
    ['password="" ready', 'password=[REDACTED] ready'],
    ['password="synthetic one two', 'password=[REDACTED] one two'],
    [String.raw`password="synthetic one\"`, 'password=[REDACTED] one\\"'],
  ])('redacts a quoted value in event text up to its closing quote: %s', (line, expected) => {
    expect(redactSensitiveData({ line })).toEqual({ value: { line: expected }, redactionCount: 1, redactedPaths: ['line'] });
  });

  it.each([
    ['token=synthetic-a&api_token="synthetic-b synthetic-c" ready', 'token=[REDACTED] [REDACTED]" ready'],
    [`token=synthetic-a&api_token='synthetic-b synthetic-c synthetic-d' ready`, `token=[REDACTED] [REDACTED]' ready`],
    ['token=synthetic-a&password="synthetic-b"&secret="synthetic-c\nsynthetic-d"', 'token=[REDACTED]\n[REDACTED]"'],
    ['token="synthetic-a synthetic-b"&password="synthetic-c synthetic-d" ready', 'token=[REDACTED] [REDACTED]" ready'],
    ['token=synthetic-a&key="b synthetic-c"&key="synthetic-d synthetic-e"', 'token=[REDACTED] [REDACTED]"&key="[REDACTED]"'],
    [String.raw`token=synthetic-a&secret="synthetic-b \" synthetic-c" ready`, 'token=[REDACTED] [REDACTED]" ready'],
    ['token=synthetic-a&secret="synthetic-b ready', 'token=[REDACTED] ready'],
    ['token=synthetic-a&secret="synthetic-b " ready', 'token=[REDACTED] " ready'],
    ['token=synthetic-a&page="1 2" ready', 'token=[REDACTED] 2" ready'],
  ])('masks a quoted value that begins inside another value: %s', (line, expected) => {
    expect(redactSensitiveData({ line }).value).toEqual({ line: expected });
    expect(redactKnownCredentials(line)).toBe(expected);
    expect(redactSnapshotText(line).value).toBe(expected);
    for (const mask of [redactKnownCredentials, (text: string) => redactSnapshotText(text).value]) expect(mask(expected)).toBe(expected);
  });

  it.each(["password=token='\ncookie:' synthetic1a", 'token=a&secret="b c"&page=1 password: synthetic1a', 'Used ghp_test.password:synthetic1a'])(
    'masks the value of a login name beside or inside another value: %j', line => {
      expect(redactSensitiveData({ line }).value.line).not.toContain('synthetic');
      expect(redactKnownCredentials(line)).not.toContain('synthetic');
      expect(redactSnapshotText(line).value).not.toContain('synthetic');
    });

  const basicPayload = Buffer.from('test-user:test-password').toString('base64');
  const urlPayload = Buffer.from('test-user:pw>>>synthetic').toString('base64url');
  const digest = 'Digest username="synthetic-a", realm="synthetic b", response="synthetic-c"';
  const expectMasked = (line: string, expected: string) => {
    const { value } = redactSensitiveData({ line });
    expect(value).toEqual({ line: expected });
    expect(value.line).not.toMatch(/synthetic|dGVz/i);
    expect(redactSensitiveData(value)).toEqual({ value, redactionCount: 0, redactedPaths: [] });
  };

  it.each([
    'Authorization: Bearer 1|synthetic-a ready',
    'authorization=Bearer id:synthetic-a ready',
    `Authorization: Basic ${urlPayload} ready`,
    `Authorization: Basic ${basicPayload}, next`,
    'proxy-authorization:basic synthetic!pair next',
    'authorization = "Basic synthetic-pair" ready',
    "{ authorization: 'Basic synthetic-pair', ok: true }",
    JSON.stringify({ authorization: 'Basic synthetic-pair', ok: true }),
    JSON.stringify({ authorization: ['synthetic-a', digest], ok: true }),
    'authorization="synthetic one"two ready',
    "proxy_Authorization='synthetic one' ready",
    'authorization="Basic "synthetic ready',
    'authorization={a}synthetic ready',
    'Authorization: synthetic-a "Proxy-Authorization": "synthetic-b"',
    'Authorization: Digest realm="synthetic-a", x-authorization="synthetic-b", response="synthetic-c"',
    'Authorization: Token id=synthetic-a;signature="synthetic-b"',
    'Authorization: AWS4-HMAC-SHA256 Credential=synthetic-a/b, SignedHeaders=host;date, Signature=synthetic-c',
    `Authorization: Digest username*=UTF-8''synthetic-a, opaque=,response = "synthetic-b" ready`,
    'authorization: SyntheticScheme synthetic-a ready',
    `authorization: got Basic Basic ${basicPayload}`,
    "headers['Authorization'] = 'synthetic-a' ready",
    'authorization => synthetic-a ready',
    `Authorization${' '.repeat(100)}: synthetic-a`,
  ])('masks an authorization value and the rest of its line in event text: %s', line => {
    const name = /^.*?authorization["'\\\]]*\s*(?:=>|[:=])\s*/i.exec(line)![0];
    expectMasked(`${line}\nhost: test`, `${name}[REDACTED]\nhost: test`);
    expectMasked(`${line}\r\nhost: test`, `${name}[REDACTED]\r\nhost: test`);
  });

  it.each([
    ['Authorization:\n  Basic synthetic-pair\nhost: test', 'Authorization:\n  [REDACTED]\nhost: test'],
    ['Authorization:\r\nsynthetic-a\r\nhost: test', 'Authorization:\r\n[REDACTED]\r\nhost: test'],
    ['{"authorization":\n  "synthetic-a"}\nready', '{"authorization":\n  [REDACTED]\nready'],
    ['Authorization: Digest username=synthetic-a,\r\n  realm=synthetic-b,\r\n\tresponse=synthetic-c\r\nhost: test', 'Authorization: [REDACTED]\r\nhost: test'],
    [JSON.stringify({ authorization: [digest], ok: true }, null, 2), '{\n  "authorization": [REDACTED]\n}'],
    [inspect({ authorization: { scheme: 'Digest', credentials: 'synthetic-'.repeat(12) } }), '{\n  authorization: [REDACTED]\n}'],
    ['authorization: {\nscheme: synthetic-a,\nkey: "}synthetic-b"\n}\nready', 'authorization: [REDACTED]\nready'],
    ['authorization: "Digest username=synthetic-a,\nresponse=synthetic-b" ready\nhost: test', 'authorization: [REDACTED]\nhost: test'],
    [String.raw`authorization: "synthetic \"` + '\nsynthetic-b" ready\nhost: test', 'authorization: [REDACTED]\nhost: test'],
    ['authorization: "synthetic-a\nhost: synthetic-b\n\nsynthetic-c', 'authorization: [REDACTED]'],
    ['authorization: [synthetic-a\nhost: synthetic-b\n\nsynthetic-c', 'authorization: [REDACTED]'],
    ['authorization: "\n authorization: synthetic\\" ready', 'authorization: [REDACTED]'],
    ['password="synthetic-a authorization: synthetic-b" synthetic-c\nready', 'password=[REDACTED]'],
    ['Authorization: synthetic-a, Proxy-Authorization:\nsynthetic-b\nready', 'Authorization: [REDACTED]\nready'],
    ['Authorization: synthetic-a, "Proxy-Authorization" :\r\nsynthetic-b,\r\n synthetic-c\r\nhost: test', 'Authorization: [REDACTED]\r\nhost: test'],
    ['authorization=a&x_authorization=\nx-authorization:\nsynthetic-a\nready', 'authorization=[REDACTED]\nready'],
    ['Authorization: synthetic-a, Proxy-Authorization:\n[synthetic-b,\nsynthetic-c]\nready', 'Authorization: [REDACTED]\nready'],
    ['Authorization: [synthetic-a}\nsynthetic-b\n]\nready', 'Authorization: [REDACTED]\nready'],
    ['Authorization: {a: [synthetic-a}\nsynthetic-b\n]\nsynthetic-c }\nready', 'Authorization: [REDACTED]\nready'],
    ['Authorization: ]}[synthetic-a]\nready', 'Authorization: [REDACTED]\nready'],
    // The quote that ends the text around the header counts as one that opens.
    ["-H 'Authorization: Basic synthetic=' https://test.local\nready", "-H 'Authorization: [REDACTED]"],
    [`${JSON.stringify({ line: `Authorization: ${digest}`, ok: true })}\nready`, '{"line":"Authorization: [REDACTED]'],
    [JSON.stringify(JSON.stringify({ authorization: digest, ok: true })), String.raw`"{\"authorization\":[REDACTED]`],
    ['authorization: "password="\nsynthetic-a" synthetic-b\nready', 'authorization: [REDACTED]\nready'],
  ])('masks an authorization value on more than one line in event text: %j', expectMasked);

  it.each([
    [`headers[ 'Authorization' ] = Digest response="synthetic-a"`, `headers[ 'Authorization' ] = [REDACTED]`],
    ['headers["authorization"\t]: synthetic-a ready', 'headers["authorization"\t]: [REDACTED]'],
    [String.raw`headers[ \"Authorization\" ] = synthetic-a ready`, String.raw`headers[ \"Authorization\" ] = [REDACTED]`],
    ['headers["authorization.value"] = "synthetic-a"', 'headers["authorization.value"] = [REDACTED]'],
    ['Authorization[0] = synthetic-a', 'Authorization[0] = [REDACTED]'],
    ['authorization[]=synthetic-a ready', 'authorization[]=[REDACTED]'],
    ['req.headers.authorization.value: Digest synthetic-a', 'req.headers.authorization.value: [REDACTED]'],
    [`headers['authorization'][ 0 ].raw = synthetic-a`, `headers['authorization'][ 0 ].raw = [REDACTED]`],
    ['headers?.authorization?.["value"] = synthetic-a', 'headers?.authorization?.["value"] = [REDACTED]'],
    ['authorization[authorization:synthetic-a]', 'authorization[authorization:[REDACTED]'],
    ['authorization.a=""authorization"="\nsynthetic-a"', 'authorization.a=[REDACTED]'],
    ['{"authorization.ts": "synthetic-a"}', '{"authorization.ts": [REDACTED]'],
  ])('masks an authorization value after a name in brackets or with more parts in event text: %s', (line, expected) => {
    expectMasked(line, expected);
    expectMasked(`${line}\nhost: test`, `${expected}\nhost: test`);
  });

  it.each([
    [`Sent Basic ${basicPayload} now`, 'Sent Basic [REDACTED] now'],
    [`Sent Basic ${urlPayload} now`, 'Sent Basic [REDACTED] now'],
    [`Sent Basic ${basicPayload}-synthetic now`, 'Sent Basic [REDACTED] now'],
    [`Sent Basic Basic ${basicPayload} now`, 'Sent Basic Basic [REDACTED] now'],
    // Without the key, the hyphen before it completes the pair.
    ['Sent Basic dGVzdDpzeW50aGV0aWF-ghp_test} now', 'Sent Basic [REDACTED] now'],
    [String.raw`{\"header\":\"Basic ${basicPayload}\"} now`, String.raw`{\"header\":\"Basic [REDACTED]\"} now`],
  ])('masks the word after Basic in event text: %s', expectMasked);

  it.each(['The Basic plan costs 5', 'Basic Overview', 'Authorization is required', 'authorization:', 'Authorization. Next: ready',
    'at check (src/authorization.ts:12:5) after 3 ms', 'src/authorization-check.test.tsx: line 4 is not used'])('keeps ordinary event text: %s', line => {
    expect(redactSensitiveData({ line })).toEqual({ value: { line }, redactionCount: 0, redactedPaths: [] });
  });

  it('keeps each stored event one line of JSON', async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), 'probefn-event-lines-'));
    try {
      const sink = new ArtifactStore({ repoRoot }).createEventSink('run_example', 'console', 'events');
      for (const text of ['authorization: "synthetic-a\nsynthetic-b', '{"authorization":["synthetic-a"', 'authorization: synthetic-a\\']) {
        await sink.append({ text, status: 200 });
      }
      const lines = (await readFile(path.join(repoRoot, sink.getCurrentRelativePath()), 'utf8')).trimEnd().split('\n');
      expect(lines.map(line => JSON.parse(line))).toEqual([
        { text: 'authorization: [REDACTED]', status: 200 },
        { text: '{"authorization":[REDACTED]', status: 200 },
        { text: 'authorization: [REDACTED]', status: 200 },
      ]);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it.each([
    'token="a authorization: b" synthetic-a',
    'Bearer secret=\'x"[secret=\'synthetic-a',
    'bearer token=`x password="\n"synthetic-a secret=\'y ',
  ])('masks at least what the known forms mask, also where quotes overlap: %j', line => {
    const words = (text: string) => text.match(/\w+/g) ?? [];
    const kept = words(redactKnownCredentials(line));
    expect(words(redactSensitiveData(line).value).filter(word => !kept.includes(word))).toEqual([]);
  });

  it.each(['\\', '"', '\\"', '[', '{', '[}', '{[', ']', ' ]', ' ', '\n ', 'authorization "', 'authorization.', 'authorization[', 'authorization[0]', '"authorization"].a', 'authorization["a.', '.a', 'authorization', 'authorization: ', 'authorization: x\n', 'authorization:\n', 'authorization:"', 'authorization\\', 'Bearer x ', 'Basic ', 'Basic dGVzdDF-ghp_x ', 'token="', 'token=a&', 'token=a&b_token="', 'token="a b"&'])(
    'reads 80,000 repeats in event text in under 500 ms of CPU time: %j', text => {
      for (const start of ['', 'authorization: ', 'authorization: "', 'authorization: [']) {
        const line = `${start}${text.repeat(80_000)}q\n`;
        const started = process.cpuUsage();
        redactSensitiveData({ line });
        expectCpuTimeBelow(started, 500);
      }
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

describe('values that follow a login name', () => {
  const masks = (text: string) => [redactSensitiveData(text).value, redactKnownCredentials(text), redactSnapshotText(text).value];

  it.each([
    ['{"api_key": "test-value-1", "ok": "Ada"}', '{"api_key": "[REDACTED]", "ok": "Ada"}'],
    ['{"accessToken":"test \\" value"}', '{"accessToken":"[REDACTED]"}'],
    ['say {\\"client_secret\\":\\"test-value-1\\"} now', 'say {\\"client_secret\\":\\"[REDACTED]\\"} now'],
    ["{ password: 'test value', user: 'Ada' }", "{ password: '[REDACTED]', user: 'Ada' }"],
    ['password: test-value-1 user: Ada', 'password: [REDACTED] user: Ada'],
    ['X-api-key: test-value-1\nAccept: text/html', 'X-api-key: [REDACTED]\nAccept: text/html'],
    ['API key: test-value-1', 'API key: [REDACTED]'],
    ['Cookie: sid=test1; theme=dark\nHost: example.test', 'Cookie: [REDACTED]\nHost: example.test'],
    ['"token" => "test value"', '"token" => "[REDACTED]"'],
    ['secret := "test value"', 'secret := "[REDACTED]"'],
    ['password = "test value"', 'password = "[REDACTED]"'],
    ['"session": "test-value-1"', '"session": "[REDACTED]"'],
    ['password: correct horse battery staple', 'password: [REDACTED]'],
    ['Token: expired', 'Token: [REDACTED]'],
    ['password: "test value\nnext line', 'password: "[REDACTED]\nnext line'],
    ['say "token: test-value-1" now', 'say "token: [REDACTED]" now'],
    ["say 'password: horse battery' now", "say 'password: [REDACTED]' now"],
    ['<p title="token: test-value-1">Ada</p>', '<p title="token: [REDACTED]">Ada</p>'],
    ['<meta name="csrf-token" content="test-value-1">', '<meta name="csrf-token" content="[REDACTED]">'],
    ['<input value="test-value-1" type="hidden" name="api_key">', '<input value="[REDACTED]" type="hidden" name="api_key">'],
    ['{"session_id":12345,"user":"A"}', '{"session_id":[REDACTED],"user":"A"}'],
    ['[{"a":{"token":-12.5e3}},{"user":"A"}]', '[{"a":{"token":[REDACTED]}},{"user":"A"}]'],
    ['{"token":0,"user":"A"}', '{"token":[REDACTED],"user":"A"}'],
    ['say {\\"token\\":12345,\\"user\\":1} now', 'say {\\"token\\":[REDACTED],\\"user\\":1} now'],
    ["{ token: 12345, user: 'Ada' }", "{ token: [REDACTED], user: 'Ada' }"],
    ['{user:1,token:12345}', '{user:1,token:[REDACTED]}'],
    ['{"token"=>12345,"user"=>"A"}', '{"token"=>[REDACTED],"user"=>"A"}'],
    ['{:token => 12345, :user => "A"}', '{:token => [REDACTED], :user => "A"}'],
    ['array("token" => 12345)', 'array("token" => [REDACTED])'],
    ['Label(name="token", value="test-value-1")', 'Label(name="token", value="[REDACTED]")'],
    ['Label(name="token", value="Show this")', 'Label(name="token", value="Show this")'],
    ['<p>Password: <b>hunter22</b></p><p>ok</p>', '<p>Password: <b>[REDACTED]</b></p><p>ok</p>'],
    ['<b>Token:</b>abc12345 x', '<b>Token:</b>[REDACTED] x'],
    ['<b>Token:</b> <code class="x">abc12345</code> x', '<b>Token:</b> <code class="x">[REDACTED]</code> x'],
    ['&lt;b&gt;Token:&lt;/b&gt; abc12345 x', '&lt;b&gt;Token:&lt;/b&gt; [REDACTED] x'],
    ['<td>Password: hunter22</td><td>x</td>', '<td>Password: [REDACTED]</td><td>x</td>'],
    ['<td>Token: </td><td>Ready</td>', '<td>Token: </td><td>Ready</td>'],
    ['{"password":12345,abc99}', '{"password":[REDACTED]'],
    ['password: 12345,abc:99', 'password: [REDACTED]'],
    ['"password":1234}abc99 ok', '"password":[REDACTED] ok'],
  ])('masks the value in %j and reads its own result the same', (text, expected) => {
    expect(masks(text)).toEqual([expected, expected, expected]);
    expect(masks(expected)).toEqual([expected, expected, expected]);
  });

  it.each([
    'Password: must be at least 8 characters', 'Enter your password: it is on the card', 'Your token is ready: open the page',
    'token: null, password: undefined', '"token": ""', 'token::before', '<x-token:>', '.token:hover { color: red }', 'max_tokens: 4096', 'keyboard: us',
    'password_hint: blue', '- Session: `sess_example`', 'Session: Opening talk', 'Cookies: accepted', 'token: {"id": 1}',
    '<meta name="keywords" content="key, monkey">',
  ])('keeps %j', text => {
    expect(masks(text)).toEqual([text, text, text]);
  });

  it('masks the fields pwd, otp and privateKey', () => {
    expect(redactSensitiveData({ pwd: 'test-value-1', otp: '123456', privateKey: 'test-value-2', keyboard: 'us' }).value)
      .toEqual({ pwd: '[REDACTED]', otp: '[REDACTED]', privateKey: '[REDACTED]', keyboard: 'us' });
  });

  it.each([
    'input[type="password"]:focus{border-color:red}', 'input[type=password]:focus,textarea:focus{border:1px solid red}', 'a.forgot-password:hover{color:#123456}',
    'input#password:focus-visible > b{top:0}', '[data-token]:not(.x){top:0}', 'input[type="password"]:-webkit-autofill{top:0}', '.x{--token:12px;--secret-token: 4px}', 'my-token:hover {top:0}',
    '[data-token]:after{a:b}', 'input[type="password"]:before,.x-token:after {a:b}', 'input[type=password]:lang(en){a:b}', 'input[type="password"]:-internal-autofill-selected{a:b}',
    'input[type=password]:focus .hint,\nb{top:0}', '.x{--token: var(--y);--token-color:#a1b2c3;--token-font: serif}', "$('#password:visible')",
    '.x{--token: 0.5rem;--b: 1}', 'a.token:hover, b,\n b {top:0}', '.x{--token: .5s ease}', '$("input[type=\'password\']:not([disabled])").each(f)', '$("input[type=password]:focus, input.b").val();', 'const s="input[type=password]:focus + label";',
    '$("[data-token]:not(.x)").val();', 'const name = "password"; const value = "Show this";', 'const value = "Show this"; const name = "password";',
  ])('keeps the style rule %j', text => {
    expect(masks(text)).toEqual([text, text, text]);
  });

  it.each([
    ['user.password:test-value-1', 'user.password:[REDACTED]'], ['config["token"]:test-value-1', 'config["token"]:[REDACTED]'], ['--token: test-value-1', '--token: [REDACTED]'],
    ['login db.password:root', 'login db.password:[REDACTED]'], ['app.token:root.a1b2c3d4e5', 'app.token:[REDACTED]'], ['Started {--token: a1b2c3d4}', 'Started {--token: [REDACTED]'],
    ['config["password"]:focus+test-value-99', 'config["password"]:[REDACTED]'],
    ['config["password"]:focus+test-value-99\n{"status":"ready"}', 'config["password"]:[REDACTED]\n{"status":"ready"}'], ['db.password:active\n{"status":"ready"}', 'db.password:[REDACTED]\n{"status":"ready"}'],
    ['db.password:focus+test-value-99 {', 'db.password:[REDACTED] {'],
  ])('masks the value in %j, which is not a style rule', (text, expected) => {
    expect(masks(text)[0]).toBe(expected);
  });

  it.each([
    ['password = test-value-1', 'password = [REDACTED]'], ['<meta name = "csrf-token" content = "test-value-1">', '<meta name = "csrf-token" content = "[REDACTED]">'],
    ['<meta content = "test-value-1" name = "csrf-token">', '<meta content = "[REDACTED]" name = "csrf-token">'], ['token=a&pwd="test-first test-second"', 'token=[REDACTED] [REDACTED]"'],
  ])('masks the value in the event text %j', (text, expected) => {
    expect(redactSensitiveData({ text }).value).toEqual({ text: expected });
  });

  it.each([
    ['a run of tag ends', `password: ${'>'.repeat(200_000)}x`], ['cookie names without a blank', 'cookie:a,'.repeat(40_000)], ['names in open quotes', '"token:-'.repeat(40_000)],
    ['values in open quotes', '"token:ab'.repeat(40_000)], ['quotes with more and more backslashes', Array.from({ length: 1_800 }, (_, index) => `password: ${'\\'.repeat(index + 1)}"x`).join('\n')], ['a long list of selectors', `a.token:hover${', b'.repeat(300)}\n{top:0}`], ['selectors before a brace', `${'a.token:hover , '.repeat(20_000)}\n{`],
    ['tags before values', 'token:<b></b>'.repeat(40_000)], ['a run of tags', `token:${'<b>'.repeat(100_000)}`], ['values before closing tags', 'token:a</p>'.repeat(40_000)], ['objects with numbers', '{"token":1,'.repeat(40_000)], ['a long number', `{"token":${'1'.repeat(400_000)}x`], ['blanks behind a number', `{"token":1${' '.repeat(400_000)}x`], ['long names behind numbers', `{"token":1,${'a'.repeat(200)}`.repeat(2_000)],
    ['cookie names before tag ends', `${'cookie:a,'.repeat(20_000)}${'>'.repeat(200_000)}`],
  ])('reads %s in linear time', (_name, text) => {
    const started = process.cpuUsage();
    redactSensitiveData({ text });
    expectCpuTimeBelow(started, 2_000);
  });

  it.each(['token = f(“', 'token: “\n', 'token: \\"', 'password: the ', 'token:', 'a-b_', 'name="token" content="', ' content="a" name='])('reads many repeats of %j in linear time', part => {
    const text = part.repeat(Math.ceil(400_000 / part.length));
    const started = process.cpuUsage();
    redactSensitiveData(text);
    expectCpuTimeBelow(started, 2_000);
  });
});
