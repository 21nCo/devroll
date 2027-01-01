import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CheckpointManifest } from '../../src/contracts/index.js';
import { ArtifactStore, snapshotTextRedactions, type SnapshotCredentialSpan } from '../../src/storage/index.js';

import { scanCheckpointHtml } from '../checkpoint-redaction.js';
import { expectCheckpointFilesAbsent, expectCpuTimeBelow, readCheckpointJson } from '../checkpoints.js';
import { compileCheckpointForms } from '../../src/core/checkpoint-long-pattern.js';
import { redactCheckpointHtml, type CheckpointTextCredential } from '../../src/core/checkpoint-html.js';
import { createCheckpointValueRanges, createCheckpointValueRedactor } from '../../src/core/checkpoint-redaction.js';
import {
  CapturedCheckpointAccessibility, CapturedCheckpointDom, createCheckpoint, recordCheckpointMetadataRedactions,
  type CheckpointCaptureSource, type CreateCheckpointOptions,
} from '../../src/core/checkpoints.js';

const password = 'test-password-value';
const bearer = 'test-bearer-value';

describe('checkpoint redaction', () => {
  let root: string;
  let store: ArtifactStore;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'probefn-checkpoint-redaction-'));
    store = new ArtifactStore({ repoRoot: root });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const capture = (
    source: Partial<CheckpointCaptureSource>, options: Partial<CreateCheckpointOptions> = {},
  ) => createCheckpoint({
    repoRoot: root, artifactStore: store, sessionId: 'sess_example', runId: 'run_example', name: 'form', browser: 'chromium',
    delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
    source: {
      url: () => 'about:blank',
      viewportSize: () => ({ width: 10, height: 10 }),
      screenshot: async () => Buffer.from('png'),
      domSnapshot: async () => `<input type="password" value="${password}"><p>Bearer ${bearer}</p><p>Public</p>`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(
        `- textbox "Password": ${password}\n- paragraph: Bearer ${bearer}\n- paragraph: Public`, [password], 0,
      ),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text: password }, { text: 'Public' }] }, 0),
      ...source,
    },
    ...options,
  });

  // Each page with its mask. A second pass over the result changes nothing.
  const expectStable = (page: string, expected = page) => {
    const first = scanCheckpointHtml(page).result.value;
    expect(first).toBe(expected);
    expect(scanCheckpointHtml(first).result.value).toBe(first);
  };

  it.each([
    ['<table><tr><td>Token:</td><td>test-1</td></tr><tr><td>Password:</td><td>test-2</td></tr></table>', '<table><tr><td>Token:</td><td>[REDACTED]</td></tr><tr><td>Password:</td><td>[REDACTED]</td></tr></table>'],
    ['<p>Public</p><p>api_key:<b>test-one</b></p>', '<p>Public</p><p>api_key:<b>[REDACTED]</b></p>'],
    ['<b>token:test-one</b>secret:<i>test-two</i>', '<b>token:[REDACTED]</b>secret:<i>[REDACTED]</i>'],
    ['<div>pass<button>word:test-one</button></div>', '<div>pass<button>word:[REDACTED]</button></div>'],
    ['<p>password=token":"test one" <b>Public</b></p>', '<p>password=[REDACTED] <b>Public</b></p>'],
    ['<p>password="token: " Public</p>', '<p>password="[REDACTED]" Public</p>'],
    ['<script>x = "Password:<input name=q>"</script>', undefined],
    ['<p>pwd:1token: test-2 b</p>', '<p>pwd:[REDACTED] [REDACTED] b</p>'],
    ['<p>Password: this is the token: test-one</p>', '<p>Password: this is the token: [REDACTED]</p>'],
  ])('masks the value of a login name in one pass in %s', (page, expected) => { expectStable(page, expected); });

  it.each([
    [`<noscript><p title='<input name="\n  csrf-token:test-1"'>Public</p></noscript>`, `<noscript><p title='<input name="\n  csrf-token:[REDACTED]"'>Public</p></noscript>`],
    ['<noscript><title><textarea title="\naccessToken:test-1"></title></noscript>', '<noscript><title><textarea title="\naccessToken:[REDACTED]"></title></noscript>'],
    ['<noscript><p title="<iframe title=&quot;\n\ndbPassword:test-1&quot;>">Public</p></noscript>', '<noscript><p title="<iframe title=&quot;\n\ndbPassword:[REDACTED]&quot;>">Public</p></noscript>'],
    [`<script>s = '<input title="Password:" class="Public">'</script>`, undefined],
    [`<script>s = '<input name="a"\n token:>Public'</script>`, undefined],
    [`<script>s = '<b title="token: test-1 x" id="y">Public</b>'</script>`, `<script>s = '<b title="token: [REDACTED] x" id="y">Public</b>'</script>`],
    ['<p>&lt;b "token" => "test-1"</p>', '<p>&lt;b "token" => "[REDACTED]"</p>'],
    ['<!--<input client_secret:Sign in testvalue >-->', '<!--<input client_secret:[REDACTED] >-->'],
    ['<p>a <b>token: test-1"x</b></p>', '<p>a <b>token: [REDACTED]</b></p>'],
  ])('leaves the quote and the tag end around the text of a value in %s', (page, expected) => { expectStable(page, expected); });

  it('finds a copy of a value whose name stands inside another hidden value', () => {
    const { result, redact } = scanCheckpointHtml('<p>Cookie: a="token:test-value-1</p>');
    expect(result.value).toBe('<p>Cookie: [REDACTED]</p>');
    expect(redact('Copy test-value-1').value).toBe('Copy [REDACTED]');
  });

  describe('in a property name of a snapshot', () => {
    const page = '<p>api_key: test-value-1</p><p>Public</p>';
    const layoutOf = async (layout: unknown, options: Partial<CreateCheckpointOptions> = {}, domSnapshot = page) => {
      await capture({ domSnapshot: async () => domSnapshot, accessibilitySnapshot: async () => '- paragraph: Public', layoutSnapshot: async () => layout }, options);
      return readFile(path.join(root, store.getCheckpointPaths('run_example', 'form').layoutPath), 'utf8');
    };

    it.each([
      ['a hidden value of the page', { 'test-value-1': 1, ok: 2 }, { '[REDACTED]': 1, ok: 2 }],
      ['a name and a value', { rows: [{ 'password: test-value-2': 'Public' }] }, { rows: [{ 'password: [REDACTED]': 'Public' }] }],
      ['a known key form', { ['ghp_' + 'testvalue2']: { text: 'api_key: test-value-1' } }, { '[REDACTED]': { text: 'api_key: [REDACTED]' } }],
    ])('masks %s and keeps the rest', async (_name, layout, expected) => {
      expect(JSON.parse(await layoutOf(layout))).toEqual(expected);
    });

    it('keeps masked names distinct and in their order', async () => {
      const layout = { 'token: test-a1': 1, 'token: test-b2': 2, '[REDACTED]_2': 3, 'token: test-c3': 4, 'token: [REDACTED]': 5 };
      const text = await layoutOf(layout);
      expect(Object.entries(JSON.parse(text) as object)).toEqual([
        ['[REDACTED]_3', 1], ['[REDACTED]_4', 2], ['[REDACTED]_2', 3], ['[REDACTED]_5', 4], ['token: [REDACTED]', 5],
      ]);
      expect(await layoutOf(JSON.parse(text))).toBe(text);
    });

    it('never masks a name of the snapshot format or a position in a list', async () => {
      const layout = { backgroundColor: 'x', elements: Array.from({ length: 3 }, () => ({ selectorHints: { testId: 'a' } })) };
      const text = await layoutOf(layout, {}, '<p>api_key: backgroundColor</p><p>token: selectorHints</p>');
      expect(JSON.parse(text)).toEqual(layout);
    });

    it('still masks the value under a sensitive name', async () => {
      const layout = { 'cookie: sid=test-value-2': 'test-one', authorization: 'test-two' };
      const text = await layoutOf(layout, { redactSensitiveSnapshotKeys: true });
      expect(text).not.toContain('test-');
      expect(Object.keys(JSON.parse(text) as object)).toEqual(['cookie: [REDACTED]', 'authorization']);
    });

    it('reads a value that writes itself, and a name that JavaScript treats specially, once', async () => {
      const toJSON = vi.fn(() => ({ 'test-value-1': 'Public' }));
      const layout = JSON.parse('{"__proto__": 1, "test-value-1": 2}') as Record<string, unknown>;
      expect(await layoutOf({ list: [layout, { toJSON }] })).toBe(`${JSON.stringify({
        list: [JSON.parse('{"__proto__": 1, "[REDACTED]": 2}'), { '[REDACTED]': 'Public' }],
      }, null, 2)}\n`);
      expect(toJSON).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ['<p>{"api_key": "test-value-1"}</p><p>Copy test-value-1</p>', '<p>{"api_key": "[REDACTED]"}</p><p>Copy [REDACTED]</p>'],
    ['<script>let a = {"token":"test-value-1"}</script><i title="test-value-1">P</i>', '<script>let a = {"token":"[REDACTED]"}</script><i title="[REDACTED]">P</i>'],
    ['<p><b>Password:</b> <span>test-value-1</span> Public</p>', '<p><b>Password:</b> <span>[REDACTED]</span> Public</p>'],
    ['<table><tr><td>Token:</td><td>test-value-1</td></tr></table>', '<table><tr><td>Token:</td><td>[REDACTED]</td></tr></table>'],
    ['<p>password: hunter<br>Next</p><p>hunter</p>', '<p>password: [REDACTED]<br>Next</p><p>hunter</p>'],
    ['<label>Password:</label><input><button>Sign in</button>', undefined],
    ['<label>Password:</label><button>Sign in</button>', undefined],
    ['<p>Token:</p><p>Overview</p>', undefined],
    ['<p>Password: must be at least 8 characters</p>', undefined],
  ])('masks what follows a login name and a colon in %s', async (page, expected) => {
    await capture({ domSnapshot: async () => page, accessibilitySnapshot: async () => '- paragraph: Public', layoutSnapshot: async () => ({}) });
    expect(await readCheckpointJson(root, store.getCheckpointPaths('run_example', 'form').domPath)).toBe(expected ?? page);
  });

  it.each([
    ['<meta name="csrf-token" content="test-value-1"><p>test-value-1</p>', '<meta name="csrf-token" content="[REDACTED]"><p>[REDACTED]</p>'],
    ['<meta content="test-value-1" name="_csrf">', '<meta content="[REDACTED]" name="_csrf">'],
    ['<meta http-equiv="Set-Cookie" content="sid=test1">', '<meta http-equiv="Set-Cookie" content="[REDACTED]">'],
    ['<span itemprop="accessToken" content="test-value-1">P</span>', '<span itemprop="accessToken" content="[REDACTED]">P</span>'],
    ['<button name="token" value="test-value-1">P</button>', '<button name="token" value="[REDACTED]">P</button>'],
    ['<meta name="csrf-param" content="authenticity_token"><meta name="keywords" content="key, token">', undefined],
  ])('masks a value whose login name is in another attribute in %s', async (page, expected) => {
    await capture({ domSnapshot: async () => page, accessibilitySnapshot: async () => '- paragraph: Public', layoutSnapshot: async () => ({}) });
    expect(await readCheckpointJson(root, store.getCheckpointPaths('run_example', 'form').domPath)).toBe(expected ?? page);
  });

  it('writes masked password and bearer values and records how many were replaced', async () => {
    await capture({});
    const paths = store.getCheckpointPaths('run_example', 'form');

    expect(await readCheckpointJson(root, paths.domPath))
      .toBe('<input type="password" value="[REDACTED]"><p>Bearer [REDACTED]</p><p>Public</p>');
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({ elements: [{ text: '[REDACTED]' }, { text: 'Public' }] });
    for (const file of [paths.domPath, paths.axPath, paths.layoutPath, paths.manifestPath]) {
      const written = await readFile(path.join(root, file), 'utf8');
      expect(written).not.toContain(password);
      expect(written).not.toContain(bearer);
    }

    const manifest = await readCheckpointJson<CheckpointManifest>(root, paths.manifestPath);
    expect(manifest.artifacts.map(({ kind, redactionCount }) => [kind, redactionCount])).toEqual([
      ['screenshot', undefined], ['dom', 2], ['ax', 2], ['layout', 1],
    ]);
    expect(manifest.redactionCount).toBe(5);
  });

  it.each<[string, Partial<CheckpointCaptureSource>]>([
    ['its HTML ends inside a tag', { domSnapshot: async () => `<input type="password" value="${password}"` }],
    ['its accessibility capture is not bound to the password field', { accessibilitySnapshot: async () => `- textbox: ${password}` }],
  ])('writes nothing when a capture cannot be redacted safely because %s', async (_, source) => {
    const write = vi.spyOn(store, 'writeArtifact');
    await expect(capture(source)).rejects.toMatchObject({ code: 'E_CHECKPOINT_CAPTURE_FAILED' });
    expect(write).not.toHaveBeenCalled();
    await expectCheckpointFilesAbsent(root, store.getCheckpointPaths('run_example', 'form'));
  });

  it('masks DOM copies of values sampled outside the markup', async () => {
    const shadow = 'test-shadow-value';
    const frame = 'test-frame-value';
    await capture({
      domSnapshot: async () => new CapturedCheckpointDom(`<p title="${shadow}">Copy ${shadow}</p><p>${frame}</p>`, new Map(), [shadow]),
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility('- paragraph: Public', [frame], 0),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.domPath))
      .toEqual({ html: '<p title="[REDACTED]">Copy [REDACTED]</p><p>[REDACTED]</p>' });
  });

  it('counts a capture mask once when a credential pattern also covers it', async () => {
    const marker = '00000000-0000-4000-8000-000000000001';
    const rows = [`TOKEN=${marker}`, `TOKEN=${marker}-tail`, `Bearer ${marker}`, `Code ${marker}`, 'Literal [REDACTED]'];
    const snapshot = rows.map(row => `- paragraph: ${row}`).join('\n');
    await capture({
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(
        snapshot.replaceAll(marker, '[REDACTED]'), [password], 4, { snapshot, marker },
      ),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions(
        { elements: rows.map(text => ({ text })) }, 4, [], marker,
      ),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({
      elements: ['TOKEN=[REDACTED]', 'TOKEN=[REDACTED]', 'Bearer [REDACTED]', 'Code [REDACTED]', 'Literal [REDACTED]']
        .map(text => ({ text })),
    });
    const manifest = await readCheckpointJson<CheckpointManifest>(root, paths.manifestPath);
    expect(manifest.artifacts.filter(({ kind }) => kind === 'ax' || kind === 'layout').map(entry => entry.redactionCount)).toEqual([4, 4]);
  });

  it('masks bare copies of a bearer credential, authorization attributes and api_key fields in the DOM', async () => {
    const attribute = (name: string, value: string) => `${name}="${value}"`;
    await capture({
      domSnapshot: async () => `<p>Bearer ${bearer}</p><p title="${bearer}">Copy ${bearer}</p>`
        + `<div ${attribute('authorization', 'Basic example')}>Public</div>`
        + `<input type="text" name="api_key" ${attribute('value', 'example')}>`,
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.domPath)).toBe(
      '<p>Bearer [REDACTED]</p><p title="[REDACTED]">Copy [REDACTED]</p>'
      + `<div ${attribute('authorization', '[REDACTED]')}>Public</div>`
      + `<input type="text" name="api_key" ${attribute('value', '[REDACTED]')}>`,
    );
  });

  it('masks short sampled values that make up a whole text field and keeps other text', async () => {
    const code = '000001';
    const text = (value: string) => ({ name: value, text: value });
    await capture({
      domSnapshot: async () => `<input name="otp" value="${code}"><input type="hidden" name="csrf" value="ab12">`
        + `<p>\n  ${code}\n</p><p title="${code}">Sent <b>${code}</b></p><p id="ab12">ab12</p><p>Order ${code}2</p>`
        + '<input name="otp" value="42"><p>42</p>',
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(
        `- paragraph: "${code}"\n- paragraph: ab12\n- paragraph: Order ${code}2\n- paragraph: "42"`, [code, '42'], 0,
      ),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions(
        { elements: [text(code), text('ab12'), text(`Order ${code}2`), text('42')] }, 0,
      ),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.domPath)).toBe(
      '<input name="otp" value="[REDACTED]"><input type="hidden" name="csrf" value="[REDACTED]">'
      + '<p>\n  [REDACTED]\n</p><p title="[REDACTED]">Sent <b>[REDACTED]</b></p><p id="ab12">[REDACTED]</p>'
      + `<p>Order ${code}2</p><input name="otp" value="[REDACTED]"><p>42</p>`,
    );
    expect(await readCheckpointJson(root, paths.axPath)).toEqual({
      snapshot: `- paragraph: "[REDACTED]"\n- paragraph: "[REDACTED]"\n- paragraph: Order ${code}2\n- paragraph: "42"`,
    });
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({
      elements: [text('[REDACTED]'), text('[REDACTED]'), text(`Order ${code}2`), text('42')],
    });
  });

  it('masks copies of a short hidden value without requiring a bound accessibility capture', async () => {
    await capture({
      domSnapshot: async () => '<input type="hidden" name="csrf" value="ab12"><p>Public</p>',
      accessibilitySnapshot: async () => '- paragraph: ab12\n- paragraph: Public',
      layoutSnapshot: async () => ({ elements: [{ text: 'ab12' }, { text: 'Public' }] }),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.axPath)).toBe('- paragraph: "[REDACTED]"\n- paragraph: Public');
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({ elements: [{ text: '[REDACTED]' }, { text: 'Public' }] });
  });

  it('masks copies of a sensitive attribute value and of its credential', async () => {
    const credential = Buffer.from('test-user:test-password').toString('base64');
    const header = `Basic ${credential}`;
    await capture({
      domSnapshot: async () => `<div authorization="${header}" data-has-token="true">Sent ${header}</div><p>Decoded ${credential}</p><p>true</p>`,
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text: `Sent ${header}` }, { text: 'true' }] }, 0),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.domPath)).toBe(
      '<div authorization="[REDACTED]" data-has-token="[REDACTED]">Sent [REDACTED]</div><p>Decoded [REDACTED]</p><p>true</p>',
    );
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({ elements: [{ text: 'Sent [REDACTED]' }, { text: 'true' }] });
  });

  it.each<[string, string, string]>([
    ['an ordinary attribute', '<i title="Bearer ', '">Public</i>'],
    ['an attribute with an encoded prefix', '<i title="Bearer&#32;', '">Public</i>'],
    ['an attribute whose name masks all of it', '<i data-key="Bearer ', '">Public</i>'],
    ['an assignment in an attribute', '<i title="TOKEN=', '">Public</i>'],
    ['a quoted assignment in a script attribute', `<i onclick="TOKEN='`, `';run()">Public</i>`],
    ['a URL parameter before another one', '<a href="/next?token=', '&amp;view=public#top">Public</a>'],
    ['a URL parameter after another sensitive one', '<a href="/next?session=1&amp;token=', '">Public</a>'],
    ['a URL in a style attribute', '<i style="background:url(/image?token=', ')">Public</i>'],
    ['a comment', '<!-- Bearer ', ' --><i>Public</i>'],
    ['a tag inside a comment', '<!-- <a href="/next?token=', '">Next</a> --><i>Public</i>'],
    ['a document type', '<!DOCTYPE html SYSTEM "/next?token=', '"><i>Public</i>'],
    ['an embedded document', `<iframe srcdoc="<i title='Bearer `, `'>Public</i>"></iframe>`],
    ['fallback markup', '<noscript><i title="Bearer&#32;', '">Public</i></noscript>'],
    ['a control inside a text element', '<style><input title="Bearer&#32;', '"></style>'],
    ['a cut-off control inside a text element', '<style><input title="Bearer&#32;', '</style>'],
  ])('masks bare copies of a credential recognized in %s in every snapshot', async (_, before, after) => {
    const value = 'test-markup-credential';
    const elements = [{ name: value, text: `Copy ${value}` }, { text: 'Public' }];
    await capture({
      domSnapshot: async () => `${before}${value}${after}<p title="${value}">Copy ${value}</p><!-- ${value} --><p>Public</p>`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(`- paragraph: Copy ${value}\n- paragraph: Public`, [], 0),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements }, 0),
      stylesSnapshot: async () => recordCheckpointMetadataRedactions({ elements }, 0),
    }, { includeStyles: true });
    const { domPath, axPath, layoutPath, stylesPath } = store.getCheckpointPaths('run_example', 'form');
    const dom = await readCheckpointJson<string>(root, domPath);
    expect(dom).not.toContain(value);
    expect(dom.endsWith('<p title="[REDACTED]">Copy [REDACTED]</p><!-- [REDACTED] --><p>Public</p>')).toBe(true);
    expect(await readCheckpointJson(root, axPath)).toEqual({ snapshot: '- paragraph: "Copy [REDACTED]"\n- paragraph: Public' });
    for (const file of [layoutPath, stylesPath]) {
      expect(await readCheckpointJson(root, file))
        .toEqual({ elements: [{ name: '[REDACTED]', text: 'Copy [REDACTED]' }, { text: 'Public' }] });
    }
  });

  const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const attributePosition = (name: string) => (text: string) => `<i ${name}="${escapeHtml(text)}">Public</i>`;
  const positions: Array<[string, (text: string, split: number) => string]> = [
    ['paragraph', text => `<p>${escapeHtml(text)}</p>`],
    ['script text', text => `<script>${text}</script>`],
    ['text split over nodes', (text, split) => `<p>${escapeHtml(text.slice(0, split))}<b>${escapeHtml(text.slice(split))}</b></p>`],
    ['comment', text => `<!-- ${text} -->`],
    ['ordinary attribute', attributePosition('title')],
    ['onclick', attributePosition('onclick')],
    ['href', text => `<a href="${escapeHtml(text)}">Public</a>`],
    ['key-named attribute', attributePosition('data-access-key')],
  ];
  // Capture a page that also shows the value on its own, and list the files that still hold it.
  const filesWithCopy = async (markup: string, value: string) => {
    const elements = [{ name: value, text: `Copy ${value}` }, { text: 'Public' }];
    await capture({
      domSnapshot: async () => `${markup}<p title="${value}">Copy ${value}</p><!-- ${value} --><p>Public</p>`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(`- paragraph: Copy ${value}\n- paragraph: Public`, [], 0),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements }, 0),
      stylesSnapshot: async () => recordCheckpointMetadataRedactions({ elements }, 0),
    }, { includeStyles: true });
    const { domPath, axPath, layoutPath, stylesPath } = store.getCheckpointPaths('run_example', 'form');
    const files = await Promise.all(Object.entries({ dom: domPath, ax: axPath, layout: layoutPath, styles: stylesPath })
      .map(async ([kind, file]) => ({ kind, text: await readFile(path.join(root, file), 'utf8') })));
    for (const { text } of files) expect(text).toContain('Public');
    return files.filter(({ text }) => text.includes(value)).map(({ kind }) => kind);
  };

  it.each<[string, string, (value: string) => string]>([
    ['double quotes and a semicolon', 'test-matrix-credential', value => `API_TOKEN="${value}";`],
    ['single quotes and code', 'test-matrix-credential', value => `API_TOKEN='${value}';run()`],
    ['back quotes', 'test-matrix-credential', value => `API_TOKEN=\`${value}\`;`],
    ['escaped quotes', 'test-matrix-credential', value => `API_TOKEN=\\"${value}\\",`],
    ['encoded quotes', 'test-matrix-credential', value => `API_TOKEN=&quot;${value}&quot;;`],
    ['quotes around separators', 'test;matrix,credential', value => `API_TOKEN="${value}";`],
    ['the end of a sentence', 'test-matrix-credential', value => `Set API_TOKEN=${value}.`],
    ['a following URL parameter', 'test-matrix-credential', value => `/next?token=${value}&view=public`],
    ['an earlier sensitive URL parameter', 'test-matrix-credential', value => `/next?session=1&token=${value}#top`],
    ['percent encoding', 'test/matrix+credential', value => `/next?token=${encodeURIComponent(value)}&view=public`],
    ['a Bearer header inside quotes', 'test-matrix-credential', value => `API_TOKEN="Bearer ${value}"`],
    ['a Basic header inside quotes', 'test-matrix-credential', value => `API_TOKEN="Authorization: Basic ${value}";`],
  ])('masks bare copies of a credential assigned with %s in every DOM position', async (_, value, assign) => {
    const text = assign(value);
    const readable: string[] = [];
    for (const [position, markup] of positions) {
      const files = await filesWithCopy(markup(text, text.indexOf('test') + 7), value);
      if (files.length) readable.push(`${position}: ${files.join(', ')}`);
    }
    expect(readable).toEqual([]);
  });

  it.each<[string, (value: string) => string]>([
    ['the whole value', value => `<i data-access-key="${value}">Public</i>`],
    ['a quoted authorization value in text', value => `<p>authorization="${value}"</p>`],
    ['an unquoted authorization value in text', value => `<p>authorization=${value}</p>`],
    ['a header', value => `<i data-private-key="Basic ${value}">Public</i>`],
    ['an encoded value', value => `<i data-access-key="${value.replaceAll('-', '%2D')}">Public</i>`],
    ['a value in a cut-off control', value => `<style><input data-access-key="${value.replaceAll('-', '&#45;')}"</style>`],
  ])('masks bare copies of %s in an attribute whose name only contains key', async (_, markup) => {
    const value = 'test-attribute-credential';
    expect(await filesWithCopy(markup(value), value)).toEqual([]);
  });

  it.each<[string, (value: string) => string]>([
    ['password in a style element', value => `<style><input type="password" value="${value}"</style>`],
    ['password in a noscript element', value => `<noscript><input type="password" value="${value}"</noscript>`],
    ['one-time code in a style element', value => `<style><input name="otp" value="${value}"</style>`],
  ])('masks bare copies of a cut-off %s', async (_, markup) => {
    const value = 'test-cut-off-value';
    expect(await filesWithCopy(markup(value), value)).toEqual([]);
  });

  it.each(['token=a&api_token', 'authorization=a&proxy_authorization'])('masks copies of a quoted value that begins inside another value: %s', async names => {
    const page = `<p>${names}="test-first test-second" ready</p><p>Copy test-first test-second ready</p><p>Public</p>`;
    for (const file of await writtenFiles(page, ['Copy test-first test-second ready', 'Public'])) {
      expect(file).not.toMatch(/test-(?:first|second)/);
      expect(file).toContain('Public');
    }
  });

  it('masks bare copies of a quoted value that contains an unescaped ampersand', async () => {
    const value = 'test&credential';
    expect(await filesWithCopy(`<p>TOKEN="${value}";</p>`, value)).toEqual([]);
  });

  it.each([String.raw`\u0061`, String.raw`\x61`, String.raw`\u{61}`])(
    'compares a quoted value with the decoded form of %s',
    async escape => {
      const value = 'test-alternate-spelling';
      const written = value.replace('a', escape);
      expect(await filesWithCopy(`<script>TOKEN="${written}";</script>`, value)).toEqual([]);
    },
  );

  it.each(['sensitive attribute', 'quoted assignment', 'text header'])(
    'compares the decoded pair from a Basic credential in a %s',
    async location => {
      const value = 'test-user:test-basic-password';
      const header = `Basic ${Buffer.from(value).toString('base64')}`;
      const markup = location === 'sensitive attribute' ? `<i authorization="${header}">Public</i>`
        : location === 'quoted assignment' ? `<script>TOKEN="${header}";</script>` : `<p>${header}</p>`;
      expect(await filesWithCopy(markup, value)).toEqual([]);
      const { domPath } = store.getCheckpointPaths('run_example', 'form');
      expect(await readCheckpointJson(root, domPath)).not.toContain(header.slice('Basic '.length));
    },
  );

  it.each(['me:pw12', 'a:b', 'test:\ufffd-password'].flatMap(pair => [
    { pair, location: 'text', markup: (header: string) => `<p>${header}</p>` },
    { pair, location: 'an assignment', markup: (header: string) => `<script>TOKEN="${header}";</script>` },
    { pair, location: 'an attribute', markup: (header: string) => `<i authorization="${header}">Public</i>` },
  ]))('compares the pair $pair of a Basic header in $location inside a sentence', async ({ pair, markup }) => {
    const elements = [{ text: `Signed in as ${pair} today` }];
    await capture({
      domSnapshot: async () => `${markup(`Basic ${Buffer.from(pair).toString('base64')}`)}<p>Signed in as ${pair} today</p>`,
      accessibilitySnapshot: async () => `- paragraph: "Signed in as ${pair} today"`,
      layoutSnapshot: async () => ({ elements }),
      stylesSnapshot: async () => ({ elements }),
    }, { includeStyles: true });
    const paths = store.getCheckpointPaths('run_example', 'form');
    for (const file of [paths.domPath, paths.axPath, paths.layoutPath, paths.stylesPath]) {
      const written = await readFile(path.join(root, file), 'utf8');
      expect(written).toContain('Signed in as [REDACTED] today');
      expect(written).not.toContain(pair);
    }
  });

  it('keeps standalone Basic text without an encoded name and value', async () => {
    const text = `Basic ${Buffer.from('test-public-text').toString('base64')}`;
    const html = `<p>${text}</p>`;
    await capture({ domSnapshot: async () => html });
    expect(await readCheckpointJson(root, store.getCheckpointPaths('run_example', 'form').domPath)).toBe(html);
  });

  const basicPairs = ['test-user:test-basic-pass', 'test-user:test-basic-password'];
  it.each<[string, (payload: string) => string]>([
    ['its own element before a block', payload => `<p>Basic <code>${payload}</code></p><p>Public</p>`],
    ['its own element before a button', payload => `<div>Basic <code>${payload}</code><button>Copy</button></div>`],
    ['its own element before inline text', payload => `<p>Basic <code>${payload}</code><span>Copy</span></p>`],
    ['one element before a line break', payload => `<p>Basic ${payload}<br>Public</p>`],
    ['two elements', payload => `<p><b>Basic </b><code>${payload.slice(0, 9)}<i>${payload.slice(9)}</i></code></p><p>Public</p>`],
    ['two elements after a cell', payload => `<table><tr><td>Name</td><td>Basic <code>${payload}</code></td><td>Public</td></tr></table>`],
    ['two lines', payload => `<pre>Basic\n${payload}</pre>`],
  ])('compares a Basic payload and its pair written in %s', async (_, markup) => {
    for (const pair of basicPairs) {
      const payload = Buffer.from(pair).toString('base64');
      expect(await filesWithCopy(markup(payload), pair)).toEqual([]);
      expect(await filesWithCopy(markup(payload), payload)).toEqual([]);
    }
  });

  it.each([
    ['a cookie string', '; Path=/; HttpOnly'], ['a list', ',test-second-entry'],
  ])('compares the first part of a quoted value that holds %s', async (_, rest) => {
    const value = 'test-cookie-value';
    expect(await filesWithCopy(`<code>SESSION_COOKIE="${value}${rest}"</code>`, value)).toEqual([]);
    expect(await filesWithCopy(`<code>SESSION_COOKIE="${value.replace('t', String.raw`\u0074`)}${rest}"</code>`, value)).toEqual([]);
  });

  it.each([String.raw`\u0061`, String.raw`\x61`, String.raw`\u{61}`])(
    'compares a template literal with spaces and the escape %s',
    async escape => {
      const value = 'test alternate spelling';
      const written = value.replace('a', escape);
      const markup = `<script>TOKEN=\`${written}\`;</script>`;
      expect(await filesWithCopy(markup, value)).toEqual([]);
      expect(await filesWithCopy(markup, written)).toEqual([]);
      expect(await readCheckpointJson(root, store.getCheckpointPaths('run_example', 'form').domPath)).not.toContain('spelling');
    },
  );

  it.each([
    ['escaped quotes', String.raw`\"`, String.raw`\u0061`], ['escaped quotes in a string', String.raw`\"`, String.raw`\\u0061`],
    ['quote entities', '&quot;', String.raw`\x61`],
  ])('compares the decoded form of a value in %s', async (_, quote, escape) => {
    const value = 'test-alternate-spelling';
    const written = value.replace('a', escape);
    expect(await filesWithCopy(`<script>run("TOKEN=${quote}${written}${quote}, next")</script>`, value)).toEqual([]);
  });

  it.each([String.raw`\u0061`, String.raw`\x61`, String.raw`\u{61}`].flatMap(escape => ['"', "'", '`'].map(quote => ({ escape, quote }))))(
    'masks the written form of the escape $escape between the quotes $quote in every file',
    async ({ escape, quote }) => {
      const written = 'test-alternate-spelling'.replace('a', escape);
      const source = `TOKEN=${quote}${written}${quote};`;
      const elements = [{ text: source }, { text: `Copy ${written}` }];
      await capture({
        domSnapshot: async () => `<script>${source}</script><p>Copy ${written}</p>`,
        accessibilitySnapshot: async () => `- paragraph: ${source}\n- paragraph: Copy ${written}`,
        layoutSnapshot: async () => ({ elements }),
        stylesSnapshot: async () => ({ elements }),
      }, { includeStyles: true });
      const paths = store.getCheckpointPaths('run_example', 'form');
      for (const file of [paths.domPath, paths.axPath, paths.layoutPath, paths.stylesPath]) {
        const text = await readFile(path.join(root, file), 'utf8');
        expect(text).toContain('Copy [REDACTED]');
        // The end of the value is spelled alike however a file escapes the backslash.
        expect(text).not.toContain('lternate-spelling');
      }
    },
  );

  // Capture a page whose other snapshots show the same texts, and read every file back.
  const writtenFiles = async (dom: string, texts: string[], rows = texts) => {
    const elements = texts.map(text => ({ text }));
    await capture({
      domSnapshot: async () => dom,
      accessibilitySnapshot: async () => rows.map(text => `- paragraph: ${JSON.stringify(text)}`).join('\n'),
      layoutSnapshot: async () => ({ elements }),
      stylesSnapshot: async () => ({ elements }),
    }, { includeStyles: true });
    const paths = store.getCheckpointPaths('run_example', 'form');
    return Promise.all([paths.domPath, paths.axPath, paths.layoutPath, paths.stylesPath]
      .map(file => readFile(path.join(root, file), 'utf8')));
  };

  it.each([
    'TOKEN=="%s"', 'TOKEN===%s', 'TOKEN === "%s"', 'TOKEN !== `%s`', 'TOKEN = "%s"', 'TOKEN = %s', 'TOKEN = TOKEN || "%s"', 'TOKEN=a||"%s"',
    'TOKEN = mode === 1 ? "%s" : other', 'TOKEN = mode ? "test-first-branch" : "%s"', 'TOKEN ? "%s" : other',
    'TOKEN = read() ?? "%s"', 'TOKEN=String("%s")', 'TOKEN = new String("%s")', 'TOKEN=b"%s"', 'TOKEN = String.raw`%s`',
    'TOKEN=%s:', 'TOKEN=%s?', 'TOKEN=%s!', 'TOKEN=%s*', 'TOKEN=%s…', 'TOKEN=%s”', 'TOKEN=“%s”', 'TOKEN=“%s” and more',
  ])('compares the assigned value in %s', async expression => {
    for (const value of ['test-expression-value', ...(/["`]%s|“%s”/.test(expression) ? ['test expression value'] : [])]) {
      const text = expression.replace('%s', value);
      const files = await writtenFiles(`<script>${text}</script><p>Copy ${value}</p>`, [text, `Copy ${value}`]);
      for (const file of files) {
        expect(file).toContain('Copy [REDACTED]');
        expect(file).not.toContain('expression');
      }
    }
  });

  it('keeps public strings and names beside an assignment', async () => {
    const html = '<script>KEY = readable; label = "Public label"; run("Public text")</script><p>Press the KEY = "</p><p>Public label</p>';
    expect(await savedDom(html)).toBe(html);
  });

  it.each([
    ['its inline element', '<p><b>Bearer test-first-</b>second-value</p>'],
    ['an inline element inside another', '<p><i><b>Bearer test-first-</b></i>second-value</p>'],
    ['its inline element in a second one', '<p><b>Bearer test-first-</b><i>second-value</i></p>'],
    ['the element that holds only the value', '<p><b>Bearer</b> <i>test-first-</i>second-value</p>'],
  ])('compares a Bearer value that goes on after %s', async (_, markup) => {
    const value = 'test-first-second-value';
    for (const file of await writtenFiles(`${markup}<p>Copy ${value}</p>`, [`Bearer ${value}`, `Copy ${value}`])) {
      expect(file).toContain('Copy [REDACTED]');
      expect(file).not.toMatch(/test-first|second-value/);
    }
  });

  it('compares a short Bearer value with and without the text after its inline element', async () => {
    const files = await writtenFiles('<p><b>Bearer <i>ab</i>c1</b>next</p><p>abc1</p><p>abc1next</p>', ['abc1', 'abc1next', 'Public']);
    for (const file of files) expect(file).not.toContain('abc1');
  });

  it.each(['Bearer %s', 'TOKEN=%s', 'TOKEN = "%s"', 'Basic %s'])(
    'compares a value that only an accessibility row shows as %s',
    async row => {
      const value = Buffer.from('test-user:test-row-value').toString('base64');
      const files = await writtenFiles(`<p>Copy ${value}</p>`, [`Copy ${value}`], [row.replace('%s', value), `Copy ${value}`]);
      for (const file of files) {
        expect(file).toContain('Copy [REDACTED]');
        expect(file).not.toContain(value);
      }
    },
  );

  it('masks a value with spaces wherever it is written with plus signs', async () => {
    const value = 'test spaced value';
    const literal = value.replaceAll(' ', '+');
    const href = `/${literal}?first=public&note=${literal}&last=public#label?copy=${literal}`;
    const expected = href.replaceAll(literal, '[REDACTED]');
    await capture({
      domSnapshot: async () => `<p>Add ${literal}</p><a href="${escapeHtml(href)}">Public</a>`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(`- paragraph: Add ${literal}\n- link "Public":\n  - /url: ${href}`, [value], 0),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ text: `Add ${literal}`, url: href }, 0),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.domPath)).toBe(`<p>Add [REDACTED]</p><a href="${escapeHtml(expected)}">Public</a>`);
    expect(await readCheckpointJson(root, paths.axPath)).toEqual({ snapshot: `- paragraph: "Add [REDACTED]"\n- link "Public":\n  - /url: "${expected}"` });
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({ text: 'Add [REDACTED]', url: expected });
  });

  it.each([['TOKEN=one+two+three', '<p>TOKEN=one+two+three</p>'], ['an attribute', '<i data-key="one+two+three">Public</i>']])(
    'masks text with spaces that equals the plus signs of %s', async (_, markup) => {
      expect(await savedDom(`${markup}<p>one two three</p>`)).toContain('<p>[REDACTED]</p>');
      expect(await savedDom('<a href="/?token=one+two+three">Public</a><p>one two three</p>')).toContain('<p>[REDACTED]</p>');
    },
  );

  it.each([
    ['a template literal that starts with a line break', '`\n%s\n`'], ['a template literal that starts with a space', '` %s`'],
    ['escaped quotes', String.raw`\"%s\"`], ['quote entities', '&quot;%s&quot;'], ['numeric quote entities', '&#39;%s&#39;'],
  ])('compares the written and decoded form of a value with spaces in %s', async (_, quoted) => {
    const value = 'test alternate spelling';
    const written = value.replace('pe', String.raw`\u0070e`);
    const files = await writtenFiles(
      `<script>run("TOKEN=${quoted.replace('%s', written)}, next")</script><p>Copy ${value}</p><p>Copy ${written}</p>`, [`Copy ${value}`, `Copy ${written}`],
    );
    for (const file of files) {
      expect(file.match(/Copy ?\[REDACTED\]/g)).toHaveLength(2);
      expect(file).not.toMatch(/alternate|elling/);
    }
  });

  it.each<[string, (payload: string) => string]>([
    ['that goes on after its inline element', payload => `<p><b>Basic ${payload.slice(0, 9)}</b>${payload.slice(9)}</p>`],
    ['that goes on in a second element', payload => `<p><b>Basic ${payload.slice(0, 9)}</b><i>${payload.slice(9)}</i></p>`],
    ['split over elements before inline text', payload => `<p>Basic <code>${payload.slice(0, 9)}<i>${payload.slice(9)}</i></code><span>Copy</span></p>`],
    ['split into three parts before inline text', payload => `<p>Basic <code>${payload.slice(0, 5)}<i>${payload.slice(5, 11)}</i>${payload.slice(11)}</code><span>Copy</span></p>`],
  ])('compares a Basic payload %s', async (_, markup) => {
    for (const pair of basicPairs) {
      const payload = Buffer.from(pair).toString('base64').replace(/=+$/, '');
      expect(await filesWithCopy(markup(payload), pair)).toEqual([]);
      expect(await filesWithCopy(markup(payload), payload)).toEqual([]);
      expect(await readCheckpointJson(root, store.getCheckpointPaths('run_example', 'form').domPath)).not.toContain(payload.slice(11));
    }
  });

  it.each<[string, (header: string) => string]>([
    ['text', header => `<p>${header}</p>`], ['an assignment', header => `<script>TOKEN="${header}";</script>`], ['an attribute', header => `<i authorization="${header}">Public</i>`],
  ])('compares a short Basic payload of %s inside a sentence', async (_, markup) => {
    const payload = Buffer.from('a:b1').toString('base64').replace(/=+$/, '');
    const text = `Sent ${payload} today`;
    for (const file of await writtenFiles(`${markup(`Basic ${payload}`)}<p>${text}</p>`, [text])) {
      expect(file).toContain('Sent [REDACTED] today');
      expect(file).not.toContain(payload);
    }
  });

  it('compares the pair of a Basic header with one byte for each character', async () => {
    const pair = 'test-user:test-p\u00e4ssword';
    const payload = Buffer.from(pair, 'latin1').toString('base64');
    for (const markup of [`<p>Basic ${payload}</p>`, `<script>TOKEN="Basic ${payload}";</script>`]) {
      expect(await filesWithCopy(markup, pair)).toEqual([]);
      expect(await filesWithCopy(markup, payload)).toEqual([]);
    }
  });

  it('keeps Basic text whose bytes are no printable pair', async () => {
    const html = `<p>Basic ${Buffer.from([0x74, 0x3a, 0x81, 0x74, 0xff, 0x74]).toString('base64')}</p>`;
    expect(await savedDom(html)).toBe(html);
  });

  it.each([
    ['a line break in back quotes', '`', '<br>', 'Public</pre>'] as const,
    ...[['a line break', '"', '<br>'], ['a line break in single quotes', "'", '<br>'], ['an empty button', '"', '<button></button>'], ['a rule', '"', '<hr>']]
      .map(([name, quote, separator]) => [`${name}, and the text right after it`, quote!, separator!, 'Next</pre><p>Public</p>'] as const),
  ])('masks every line of a quoted value that holds %s', async (_, quote, separator, rest) => {
    const lines = ['-----test first line-----', 'test-second-line', '-----test last line-----'];
    const files = await writtenFiles(
      `<pre>PRIVATE_KEY=${quote}${lines.join(separator)}${quote}${separator}${rest}`, [...lines, 'Public'],
    );
    for (const file of files) {
      expect(file).toContain('Public');
      expect(file).not.toMatch(/first|second|last|Next/);
    }
  });

  it('masks a quoted value without a closing quote up to the next element', async () => {
    const files = await writtenFiles('<div>TOKEN="test alpha beta<br>Public</div><p>test alpha beta</p>', ['test alpha beta', 'Public']);
    for (const file of files) {
      expect(file).toContain('Public');
      expect(file).not.toMatch(/alpha|beta/);
    }
  });

  it.each([
    ['an apostrophe', "it's test value", "/next?note=it's+test+value"],
    ['a quote in an earlier parameter', 'test spaced value', '/next?a={"q":1}&note=test+spaced+value'],
    ['a parameter without a name', 'test spaced value', '/?=test+spaced+value'],
  ])('masks a known value written with plus signs in a link with %s', async (_, value, href) => {
    const files = await writtenFiles(`<i data-key="${value}">Public</i><a href="${escapeHtml(href)}">Public</a>`, [href, 'Public']);
    for (const file of files) {
      expect(file).toContain('Public');
      expect(file).not.toMatch(/\+value/);
    }
  });

  it.each([
    ['<p>authorization=test-first&amp;token="test-second test-third" ready</p>', '<p>authorization=[REDACTED]</p>'],
    ['<p>authorization=token="test-second test-third" ready</p>', '<p>authorization=[REDACTED]</p>'],
    ['<p>authorization=token=</p><p>test-second ready</p>', '<p>authorization=[REDACTED]</p><p>[REDACTED] ready</p>'],
  ])('masks the value of a second sensitive name inside an authorization value: %s', (html, expected) => {
    expect(scanCheckpointHtml(html).result.value).toBe(expected);
  });

  it.each(['authorization=', ''])('masks a short key after %j and each copy that an invisible character breaks up', name => {
    for (const prefix of ['ghp', 'xoxb']) {
      const key = `${prefix}${prefix === 'ghp' ? '_' : '-'}ab`;
      const { result, redact } = scanCheckpointHtml(`<p>${name}${key}</p>`);
      expect(result.value).toBe(`<p>${name}[REDACTED]</p>`);
      for (let index = 1; index < key.length; index++) {
        const copy = `${key.slice(0, index)}\u200b${key.slice(index)}`;
        expect(redact(`Copy ${copy} ready`).value).toBe('Copy [REDACTED] ready');
      }
    }
  });

  describe.each(['=', '==', '~', '-', '+', '/'])('a Bearer token that ends in %s', filling => {
    it.each([
      ['whole', (token: string) => `<p>Bearer ${token} ready</p>`],
      ['split across elements', (token: string) => `<p>Bearer <b>${token.slice(0, 5)}</b><i>${token.slice(5)}</i> ready</p>`],
      ['split again before it is filled up', (token: string) => `<p>Bearer <b>${token.slice(0, 5)}</b>${token.slice(5, 16)}<i>${token.slice(16)}</i> ready</p>`],
      ['in an attribute', (token: string) => `<i title="Bearer ${token}">ready</i>`],
    ])('is masked with its copies when it is %s', (_, markup) => {
      const word = 'test-token-value';
      const { result, redact } = scanCheckpointHtml(markup(word + filling));
      expect(result.value).not.toMatch(/test-|token|value/);
      for (const copy of [word, word + filling]) {
        expect(redact(`Copy ${copy} ready`).value).toBe('Copy [REDACTED] ready');
        expect(redact(`/next?id=${encodeURIComponent(copy)}&view=public`).value).toBe('/next?id=[REDACTED]&view=public');
      }
    });
  });

  describe('an authorization value', () => {
    const key = 'test-key-value-1';
    const digest = 'Digest username="test-user-name", realm="test", response="test-response-value"';

    it.each([
      ['a scheme and a key', `Authorization: ApiKey ${key}`, [key, `ApiKey ${key}`]],
      ['one word', `Authorization: ${key}`, [key]],
      ['a Negotiate token', 'Authorization: Negotiate dGVzdC10b2tlbi12YWx1ZQ==', ['dGVzdC10b2tlbi12YWx1ZQ==']],
      ['a Digest header', `Authorization: ${digest}`, [digest, 'test-user-name', 'test-response-value']],
      ['a signature', 'Authorization: AWS4-HMAC-SHA256 Credential=test-key-id/20260101, SignedHeaders=host;date, Signature=test-signature-value',
        ['test-key-id/20260101', 'test-signature-value']],
      ['two words after an equals sign', `authorization=ApiKey ${key}`, [key, `ApiKey ${key}`]],
      ['two words after a spaced equals sign', `authorization = ApiKey ${key}`, [key]],
      ['two words in quotes', `authorization="ApiKey ${key}"`, [key]],
      ['a longer name', `Proxy-Authorization: ApiKey ${key}`, [key]],
      ['a header in quotes', `curl -H 'Authorization: ApiKey ${key}' https://example.test`, [key]],
      ['a JSON property', JSON.stringify({ authorization: `ApiKey ${key}`, accept: 'text/html' }), [key]],
      ['a JSON property inside a string', JSON.stringify(JSON.stringify({ authorization: `ApiKey ${key}`, accept: 'text/html' })), [key]],
    ])('is masked with its copies: %s', async (_, text, values) => {
      const copies = values.map(value => `Copy ${value} ready`);
      for (const position of positions.map(([, write]) => write(text, text.length - 6))) {
        const page = `${position}<p>Public</p>${copies.map(copy => `<p>${escapeHtml(copy)}</p>`).join('')}`;
        for (const file of await writtenFiles(page, [text, ...copies, 'Public'])) {
          expect(file).toContain('Public');
          expect(file).toContain('Copy [REDACTED] ready');
          for (const value of values) for (const word of value.split(/[\s"=]+/)) if (/test-|dGVz/.test(word)) expect(file).not.toContain(word);
        }
      }
    });

    it.each([
      ['<p>Authorization: ApiKey test-a</p><p>Public</p>', '<p>Authorization: [REDACTED]</p><p>Public</p>'],
      ['<p>authorization=ApiKey test-a<br>Public</p>', '<p>authorization=[REDACTED]<br>[REDACTED]</p>'],
      ['<p>Authorization: ApiKey test-a<br>Public</p>', '<p>Authorization: [REDACTED]<br>Public</p>'],
      ['<p><b>Authorization:</b> <code>ApiKey test-a</code></p><p>Public</p>', '<p><b>Authorization:</b> <code>[REDACTED]</code></p><p>Public</p>'],
      ['<p><b>Authorization: ApiKey</b> <i>test-a</i></p>', '<p><b>Authorization: [REDACTED]</b>[REDACTED]<i>[REDACTED]</i></p>'],
      ['<table><tr><th>Authorization:</th>\n<td>ApiKey test-a</td></tr></table>', '<table><tr><th>Authorization:</th>\n<td>[REDACTED]</td></tr></table>'],
      ['<p>Authorization: ApiKey test-a <button>Copy</button></p>', '<p>Authorization: [REDACTED] <button>Copy</button></p>'],
      ['<p>Authorization: <button><i>Copy</i></button> ApiKey test-a</p>', '<p>Authorization: <button><i>[REDACTED]</i></button>[REDACTED]</p>'],
      ['<label>Authorization:</label><input><button>Send</button>', '<label>Authorization:</label><input><button>Send</button>'],
      ['<label>Authorization:</label><textarea>ApiKey test-a</textarea><p>Public</p>', '<label>Authorization:</label><textarea>[REDACTED]</textarea><p>Public</p>'],
      ['<pre>Authorization: ApiKey test-a\nHost: test</pre>', '<pre>Authorization: [REDACTED]\nHost: test</pre>'],
      ['<pre><b>Authorization</b>: Digest a=test-a,\n  b=test-b\nHost: test</pre>', '<pre><b>Authorization</b>: [REDACTED]\nHost: test</pre>'],
      ['<p>Authorization: Digest a=test-a,\nb=test-b\n</p><p>Public</p>', '<p>Authorization: [REDACTED]\n</p><p>Public</p>'],
      ['<p>Authorization: Digest <b>a=test-a,</b>\nb=test-b</p><p>Public</p>', '<p>Authorization: [REDACTED]<b>[REDACTED]</b>[REDACTED]</p><p>Public</p>'],
      ['<script>f({"Authorization":"ApiKey test-a","accept":"text/html"});g()</script>', '<script>f({"Authorization":"[REDACTED]","accept":"text/html"});g()</script>'],
      ['<script>f("Authorization: ApiKey test-a");g()</script>', '<script>f("Authorization: [REDACTED]");g()</script>'],
      ['<script>f("Authorization: Digest a="test-a", b="test-b"");\ng()</script>', '<script>f("Authorization: [REDACTED]</script>'],
      ['<p>Learn authorization</p><p>Authorization: ApiKey test-a</p>', '<p>Learn authorization</p><p>Authorization: [REDACTED]</p>'],
      ['<button>Authorization: ApiKey test-a</button><i>Public</i>', '<button>Authorization: [REDACTED]</button><i>Public</i>'],
      ["<p><b>'Authorization:</b> test-a' next</p>", "<p><b>'Authorization:</b> [REDACTED]</p>"],
      ['<p>Authorization: "ApiKey <b>test-a" next</b></p>', '<p>Authorization: [REDACTED]<b>[REDACTED]</b></p>'],
      ['<p>password="test-b, {"Authorization":"Token test-a","ok":1} next</p>', '<p>password=[REDACTED] next</p>'],
      ['<p>Authorization:</p><p><input type="hidden" value="3">ApiKey test-a</p>', '<p>Authorization:</p><p><input type="hidden" value="3">[REDACTED]</p>'],
      ['<label>Authorization:</label><select><option>ApiKey test-a</option></select><p>Public</p>', '<label>Authorization:</label><select><option>[REDACTED]</option></select><p>Public</p>'],
      ["<pre>'Authorization': 'Basic ' + btoa('test:test-a')\nPublic</pre>", "<pre>'Authorization': [REDACTED]</pre>"],
      ['<pre>headers["Authorization"] = "Token " +\n"test-a";\nPublic</pre>', '<pre>headers["Authorization"] = [REDACTED]</pre>'],
      ['<script>f("Authorization: Token " + "test-a");\ng()</script>', '<script>f("Authorization: [REDACTED]</script>'],
      ['<pre>"Authorization:" + " Token test-a"\nPublic</pre>', '<pre>"Authorization:[REDACTED]</pre>'],
      ['<pre>"Authorization: " + key + "/test-a"\nPublic</pre>', '<pre>"Authorization: [REDACTED]</pre>'],
      ['<p>“Authorization”: “Token test-a”, Public</p>', '<p>“Authorization”: “[REDACTED]”, Public</p>'],
      ['<p>&amp;quot;Authorization&amp;quot;: &amp;quot;Token test-a&amp;quot;, Public</p>', '<p>&amp;quot;Authorization&amp;quot;: &amp;quot;[REDACTED]&amp;quot;, Public</p>'],
      ['<pre>"Authorization": "Token " \\\n"test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>Authorization: ApiKey test-b "X-Authorization": "Token " \\\n"test-a"\nPublic</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<pre>"Authorization": "Token " /* a */ + "test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>"Authorization": "Token " + // a\n"test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>-H "Authorization: Token test-a" \\\n-H "Accept: text/html"</pre>', '<pre>-H "Authorization: [REDACTED]" \\\n-H "Accept: text/html"</pre>'],
      ['<pre>/* Authorization: "Token test-a" /* open</pre>', '<pre>/* Authorization: [REDACTED]</pre>'],
      ['<pre>"x"\nAuthorization: "Token test-a"\n/* open\nPublic</pre>', '<pre>"x"\nAuthorization: [REDACTED]</pre>'],
      ['<pre>"Authorization": "Basic " +\r\nbtoa("test:test-a")\r\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>"Authorization": "Token ".\n\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      [String.raw`<pre>{\"Authorization\": \"Token \"\n  + \"test-a\"}</pre>`, String.raw`<pre>{\"Authorization\": [REDACTED]</pre>`],
      ['<pre>"Authorization": "Token " f"test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>"Authorization": "Token "\nf"test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>"Authorization": "Token " &amp; "test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>"Authorization": "Token " ~ "test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>"Authorization": "Token " &lt;&lt; "test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>"Authorization:" /* Authorization: Token test-a */ + "x"\nPublic</pre>', '<pre>"Authorization:[REDACTED]</pre>'],
      ['<pre>"Authorization": /* a */\n"ApiKey test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>"Authorization": // a\n"ApiKey test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<pre>h = "Authorization:" \\\n    "ApiKey test-value-1"</pre><p>Copy ApiKey test-value-1 ready</p>', '<pre>h = "Authorization:[REDACTED]</pre><p>Copy [REDACTED] ready</p>'],
      ['<p>Authorization is required</p><p>Authorization:</p>', '<p>Authorization is required</p><p>Authorization:</p>'],
      // Text that clearly starts something else.
      ['<pre>curl -H "Authorization: Token test-a" https://example.test</pre>', '<pre>curl -H "Authorization: [REDACTED]" https://example.test</pre>'],
      ['<pre>Authorization: "Token test-a"\nHost: test</pre>', '<pre>Authorization: "[REDACTED]"\nHost: test</pre>'],
      ['<pre>{\n  "Authorization": "Token test-a"\n}\n\nResponse: ok</pre>', '<pre>{\n  "Authorization": "[REDACTED]"\n}\n\nResponse: ok</pre>'],
      ['<pre>f({\n  authorization: a,\n});\ng()</pre>', '<pre>f({\n  authorization: [REDACTED]\n});\ng()</pre>'],
      ['<pre>Authorization: ApiKey test-a\n\n{"ok":1}</pre>', '<pre>Authorization: [REDACTED]\n\n{"ok":1}</pre>'],
      ['<pre>{ Authorization: "", ok: 1 }</pre>', '<pre>{ Authorization: "", ok: 1 }</pre>'],
      // An empty line after a statement.
      ['<pre>h.Authorization = "Token " + "test-a";\ng();\n\nPublic</pre>', '<pre>h.Authorization = [REDACTED]\n\nPublic</pre>'],
      ['<p>h.Authorization = "Token " + f(a);\n\n"test-a"</p>', '<p>h.Authorization = [REDACTED]</p>'],
      ['<pre>h.Authorization = “Token;\n\ntest-a”\nPublic</pre>', '<pre>h.Authorization = [REDACTED]</pre>'],
      // Text that can belong to the value.
      ['<pre>Authorization: Digest a=test-a,\nb=test-b\nPublic</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<pre>Authorization: a + // b\nf("test-a")\nPublic</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<pre>Authorization: a\n+ "test-a"\nPublic</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<pre>f("Authorization: Token %s\\n", "test-a")\nPublic</pre>', '<pre>f("Authorization: [REDACTED]</pre>'],
      ['<pre>["Authorization: Token ", "test-a"].join("")</pre>', '<pre>["Authorization: [REDACTED]</pre>'],
      ['<pre>["Authorization: Token", "test-a"].join(" ")</pre>', '<pre>["Authorization: [REDACTED]</pre>'],
      [String.raw`<pre>printf("Authorization: Basic %s\r\nHost: x\r\n", "test-a")</pre>`, '<pre>printf("Authorization: [REDACTED]</pre>'],
      ['<pre>f("Authorization: Token %1$s", "test-a")</pre>', '<pre>f("Authorization: [REDACTED]</pre>'],
      ['<pre>"Authorization" = "Token {0};v=1" -f "test-a"</pre>', '<pre>"Authorization" = [REDACTED]</pre>'],
      ['<pre>["Authorization: AWS4-HMAC-SHA256", "test-a"].join(" ")</pre>', '<pre>["Authorization: [REDACTED]</pre>'],
      ['<pre>["Authorization: Digest user:", "test-a"].join("")</pre>', '<pre>["Authorization: [REDACTED]</pre>'],
      ['<pre>Authorization: Token\ntest-a\nHost: test</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<script>h = {Authorization: new\nString("test-a")};</script>', '<script>h = {Authorization: [REDACTED]</script>'],
      ['<script>a = "<input>"; h.Authorization = "Token " + "test-a";\n\nb()</script>', '<script>a = "<input>"; h.Authorization = [REDACTED]\n\nb()</script>'],
      ['<pre>Authorization: Token\nHost: test</pre>', '<pre>Authorization: [REDACTED]\nHost: test</pre>'],
      ['<pre>Authorization: AWS4-HMAC-SHA256 \nCredential=test-a/2026, \nSignature=test-b</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<pre>Authorization: Digest\nresponse="test-a"</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<pre>Authorization: api-key\ntest-a\nHost: test</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<pre>Authorization: HMAC-SHA256\nHost: test</pre>', '<pre>Authorization: [REDACTED]\nHost: test</pre>'],
      ['<pre>Authorization: test-1\nname=x</pre>', '<pre>Authorization: [REDACTED]\nname=x</pre>'],
      ['<pre>Authorization: SCRAM-SHA-256\nr=test-a</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<pre>Authorization: ApiKey\ntest:test-a\nHost: test</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<pre>Authorization: Negotiate dGVzdC1maXJzdC0x\r\ndGVzdC1sYXN0==\r\nHost: test</pre>', '<pre>Authorization: [REDACTED]</pre>'],
      ['<pre>Authorization: ApiKey test-1\nPublic words</pre>', '<pre>Authorization: [REDACTED]\nPublic words</pre>'],
      ['<pre>["Authorization: HMAC-SHA256", "test-a"].join(" ")</pre>', '<pre>["Authorization: [REDACTED]</pre>'],
      ['<pre>h["Authorization"] += "Token test-a";\ng()</pre>', '<pre>h["Authorization"] += "[REDACTED]";\ng()</pre>'],
      ['<p>authorization ??= ApiKey test-a</p><p>Public</p>', '<p>authorization ??= [REDACTED]</p><p>Public</p>'],
      ['<pre>"Authorization": "Basic " + // the user (admin)\n\n  btoa("test-a")</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      ['<script>h = {Authorization: `Token ${`,test-a`}`};</script>', '<script>h = {Authorization: [REDACTED]</script>'],
      ['<p>Authorization: <input type="checkbox">ApiKey test-a</p>', '<p>Authorization: <input type="checkbox">[REDACTED]</p>'],
      ['<pre>(("Authorization: Token")) + "test-a"</pre>', '<pre>(("Authorization: [REDACTED]</pre>'],
      ['<pre>"Authorization": "Token" unknown "test-a"\nPublic</pre>', '<pre>"Authorization": [REDACTED]</pre>'],
      // A tag holds the names of attributes and shows no line.
      ...[
        '<iframe srcdoc="<p>x</p><img authorization: abc>"></iframe>', '<iframe srcdoc="<img authorization: abc />"></iframe>',
        `<iframe srcdoc="<div authorization: abc class='b'>Public</div authorization: abc>"></iframe>`,
        '<noscript><div authorization: abc>Public</div></noscript>', '<div authorization: abc title="b">Public</div>',
        '<noscript><title><iframe title="a > b" authorization: abc></title><p>Public</p></noscript>',
        `<noscript><p title='<input authorization: abc d'>Public</p></noscript>`,
        '<noscript><textarea><input name="Authorization: abc"></textarea><p>Public</p></noscript>',
        `<noscript><textarea><input value='{"Authorization": "abc"}'></textarea><p>Public</p></noscript>`,
        '<noscript><!-- <input name="Authorization: abc"> --><p>Public</p></noscript>',
        '<noscript><p title="<input name=authorization:">Public</p></noscript>',
        '<noscript><b title="Authorization: ApiKey test-a">Public</b></noscript>', '<!-- <b title="Authorization: ApiKey test-a"> -->',
        `<script>s = '<input title="Authorization&#58; ApiKey test-a">'; go()</script>`, `<style>/* <b title='Authorization: ApiKey test-a'> */</style>`,
        String.raw`<script>s = "<b class=\"a > b\" title=\"Authorization: ApiKey test-a\">"; go()</script>`,
      ].map(html => [html, html]),
      // In a tag that text spells out, only tokens and assigned values are masked.
      [`<script>s = '<input title="Authorization: Bearer test-a">'; go()</script>`, `<script>s = '<input title="Authorization: Bearer [REDACTED]">'; go()</script>`],
      [
        '<noscript><!-- <input authorization="authorization=tok-377-xy" x-authorization="Authorization: tok-377-xy"> --><p>Public</p></noscript>',
        '<noscript><!-- <input authorization="[REDACTED]" x-authorization=[REDACTED] --><p>Public</p></noscript>',
      ],
      [`<script>s = '<b title="a">x</b>'; h.Authorization = "Token " + "test-a";</script>`, `<script>s = '<b title="a">x</b>'; h.Authorization = [REDACTED]</script>`],
      [`<!-- <b title="a"> Authorization: ApiKey test-a -->`, '<!-- <b title="a"> Authorization: [REDACTED] -->'],
      ['<noscript><title><iframe name=authorization:</title><p>test-a</p></noscript>', '<noscript><title><iframe name=authorization:</title><p>[REDACTED]</p></noscript>'],
      ['<pre>&lt;input> Authorization: Token test-a</pre>', '<pre>&lt;input> Authorization: [REDACTED]</pre>'],
    ])('ends with its quotes or with the line that the page shows: %s', async (html, expected) => {
      expect(await savedDom(html)).toBe(expected);
      expect(await savedDom(expected)).toBe(expected);
    });

    it.each([
      `Authorization: ${key} now`, `x_authorization: Digest response='${key}'`, `authorization=id=${key}&view=1`, `Authorization: Token id=${key}}, [`,
      `Authorization: Digest id="test-first-value", Proxy-Authorization: ApiKey ${key}`, `Authorization: ApiKey a=1\n  X-Authorization: Token id="${key}"`,
      `say "Authorization = "Token " + f("${key}")`, `Authorization: ApiKey test-first-value "X-Authorization:" + " Token ${key}"`,
      `"Authorization: " + "${key}"`, `“Authorization”: “Token ${key}”`, `"Authorization": "Token " /* a */ + "${key}"`,
      `"Authorization": “Token ” + “${key}”`, `“Authorization: ” + “${key}”`, `Authorization: Digest response=“${key}”`,
      `&quot;Authorization&quot;: &quot;Token &quot; + &quot;${key}&quot;`, `"Authorization": /* a */\n"Token ${key}"`,
      `Authorization: Digest\nresponse="${key}"`, `h["Authorization"] += "Token ${key}"`,
      `"Authorization": "Basic " + btoa(user + ":${key}")`, `Authorization: \`Token \${\`,${key}\`}\``,
      `Authorization: OAuth oauth_token="${'test-first-'.repeat(120)}", oauth_signature="${key}"`,
      `Authorization: "Token " + "${key}"`, `Authorization: 'Basic ' + btoa('${key}')`,
      JSON.stringify({ authorization: `Token a="test-first-value";id="${key}";token="test-last-value"`, ok: 1 }),
      JSON.stringify({ authorization: `Digest response="${key}"` }),
    ])('is found in its copies without the text around it: %s', text => {
      const { result, redact } = scanCheckpointHtml(`<p>${escapeHtml(text)}</p>`);
      expect(result.value).not.toContain(key);
      expect(redact(`Copy ${key} ready`).value).toBe('Copy [REDACTED] ready');
    });

    it('leaves the copies of a value in a tag that text spells out, unless it is assigned', () => {
      const { redact } = scanCheckpointHtml(`<script>s = '<b title="Authorization: ApiKey ${key}" data-authorization="ApiKey test-assigned-value">';</script>`);
      expect(redact(`Copy ${key} ready`).value).toBe(`Copy ${key} ready`);
      expect(redact('Copy ApiKey test-assigned-value ready').value).toBe('Copy [REDACTED] ready');
    });

    it('finds the copies of a value that starts like a scheme', () => {
      const { redact } = scanCheckpointHtml('<p>Authorization: ApiKey msauth123456789012345678</p>');
      expect(redact('Copy msauth123456789012345678 ready').value).toBe('Copy [REDACTED] ready');
    });

    it.each([
      ['AWS4-HMAC-SHA256', `<p>Authorization: AWS4-HMAC-SHA256 Credential=${key}/2026, Signature=test-signature-value</p>`],
      ['SCRAM-SHA-256', `<p>Authorization: <b>SCRAM-SHA-256</b> <i>r=${key}</i></p>`], ['ApiKey', `<p>Authorization: ApiKey ${key}</p>`],
      ['MSAuth1.0', `<p>Authorization: MSAuth1.0 ${key}</p>`], ['Negotiate', '<p>Authorization: Negotiate</p>'],
      ['Kerberos', `<p>&amp;quot;Authorization&amp;quot;: &amp;quot;Kerberos ${key}&amp;quot;</p>`],
      ['HMAC-SHA256', `<pre>["Authorization: HMAC-SHA256", "${key}", "authorization_header"]</pre>`],
      ['authorization_header', `<pre>["Authorization: HMAC-SHA256", "${key}", "authorization_header"]</pre>`],
      ['Negotiate', `<p>Authorization: %4Eegotiate ${key}</p>`],
    ])('leaves its scheme and header names readable elsewhere: %s', (word, html) => {
      const { result, redact } = scanCheckpointHtml(html);
      expect(result.value).toContain('[REDACTED]');
      expect(result.value).not.toContain(key);
      expect(redact(`Use ${word} here`).value).toBe(`Use ${word} here`);
    });

    it.each([
      ['test-credential-value', ''], ['TestCredentialValue', ''], ['test-hmac-value', ''], ['testtoken2026', ' (expires soon)'], ['ApiKey authorization-t3st-1', ''],
    ])('is found in its copies when it reads like a scheme: %s', (value, after) => {
      const { result, redact } = scanCheckpointHtml(`<p>Authorization: <code>${value}</code>${after}</p>`);
      expect(result.value).not.toContain(value);
      // A value next to other text of the header can take the blank after it along.
      expect(redact(`Copy ${value.replace('ApiKey ', '')} ready`).value).toMatch(/^Copy \[REDACTED\] ?ready$/);
    });

    it('does not stop a snapshot whose property names repeat words of the header', async () => {
      const layout = { 'AWS4-HMAC-SHA256': true, rows: [{ 'Restricted area': [{ 'Authorization: required': 1, 'test-user-name': 'Public' }] }] };
      await capture({
        domSnapshot: async () => '<p>Authorization: AWS4-HMAC-SHA256 realm="Restricted area", username="test-user-name"</p>',
        accessibilitySnapshot: async () => ({ snapshot: '- paragraph: Public' }), layoutSnapshot: async () => layout,
      });
      expect(await readCheckpointJson(root, store.getCheckpointPaths('run_example', 'form').layoutPath)).toEqual(layout);
    });

    it('is found in the copy of a part when its joined strings stand in two elements', () => {
      const { result, redact } = scanCheckpointHtml(`<p>"Authorization: " <b>+ "${key}</b>-end"</p>`);
      expect(result.value).not.toContain('test-');
      expect(redact(`Copy ${key} ready`).value).toBe('Copy [REDACTED] ready');
    });

    it('does not record the code after it', () => {
      const { result, redact } = scanCheckpointHtml(`<pre>h.Authorization = "Token " + "${key}";\n${'a();\n'.repeat(250)}b("Public words");</pre>`);
      expect(result.value).toBe('<pre>h.Authorization = [REDACTED]</pre>');
      expect(redact(`Copy ${key}, Public words`).value).toBe('Copy [REDACTED], Public words');
    });

    it.each(['Authorization: Digest response="a1b2c3"', 'Authorization: ApiKey abc-123'])('is found in its copies when it is short and has letters and digits: %s', text => {
      const { redact } = scanCheckpointHtml(`<p>${text}</p>`);
      const value = /[\w-]+(?="?$)/.exec(text)![0];
      expect(redact(`Copy ${value} ready`).value).toBe('Copy [REDACTED] ready');
      expect(redact('Copy utf-8 ready').value).toBe('Copy utf-8 ready');
    });

    it('is found as a word of a sentence when it is short and has letters and digits', () => {
      const { redact } = scanCheckpointHtml('<p>Authorization: ApiKey abc123</p><p>Authorization: Token public</p>');
      expect(redact('Copy abc123, xabc123, abc123- and public').value).toBe('Copy [REDACTED], xabc123, [REDACTED]- and public');
      expect(redact(`${'a-'.repeat(6_000_000)} abc123`).value.endsWith(' [REDACTED]')).toBe(true);
    });

    it('is found inside many other assigned values', () => {
      const values = Array.from({ length: 2_600 }, (_, index) => `test-${index}-`.padEnd(900, 'yz'));
      const { result, redact } = scanCheckpointHtml(values.map(value => `<p>token="Authorization=ApiKey ${value}"</p>`).join(''));
      expect(result.value).not.toContain('test-');
      expect(redact(`Copy ${values.at(-1)!} ready`).value).toBe('Copy [REDACTED] ready');
    });

    it.each([40, 400])('is found in its copies on a page with 4.5 million characters of values of %i characters', length => {
      const values = Array.from({ length: Math.ceil(4_500_000 / length) }, (_, index) => `test-${index}-`.padEnd(length, 'yz'));
      const { result, redact } = scanCheckpointHtml(values.map(value => `<p>Authorization: ApiKey ${value}</p>`).join(''));
      expect(result.value).not.toContain('test-');
      expect(redact(`Copy ${values.at(-1)!} ready`).value).toBe('Copy [REDACTED] ready');
    });

    it.each([
      ['a parameter', (value: string) => `<p>Authorization: Digest a="${value}"</p>`],
      ['a name', (value: string) => `<p>authorization${value}: test-a</p>`],
      ['a string after the value', (value: string) => `<script>f({Authorization:t});var a="${value}"</script>`],
      ['blanks after the value', (value: string) => `<pre>Authorization: "test-a"${value.replaceAll('x', ' ')}b</pre>`],
    ])('is masked beside %s of 12 million characters', (_, markup) => {
      expect(scanCheckpointHtml(markup('x'.repeat(12_000_000))).result.value).toContain('[REDACTED]');
    });

    it.each([
      ['headers', (count: number) => '<p>Authorization: ApiKey test-a</p>'.repeat(count)],
      ['headers in one element', (count: number) => `<pre>${'Authorization: Digest a="test-a"\n'.repeat(count)}</pre>`],
      ['open quotes', (count: number) => `<pre>${`'Authorization: "test-a [\n`.repeat(count)}</pre>`],
      ['quotes of two kinds', (count: number) => `<pre>${`"Authorization: 'test-a' [ `.repeat(count)}</pre>`],
      ['names without a value', (count: number) => `<p>${'authorization '.repeat(count)}</p>`],
      ['open typographic quotes', (count: number) => `<pre>${'Authorization: “test-a\n'.repeat(count)}</pre>`],
      ['typographic quotes with one end', (count: number) => `<pre>${'Authorization: “test-a\n'.repeat(count)}”x</pre>`],
      ['joined strings', (count: number) => `<pre>${'Authorization: "a" +\n'.repeat(count)}</pre>`],
      ['headers without blanks in many elements', (count: number) => '<p>Authorization:test-a</p>'.repeat(count)],
      ['joined strings in many elements', (count: number) => '<pre>"Authorization": "a" + b;\n\nc</pre>'.repeat(count)],
      ['open quotes before empty lines', (count: number) => `<pre>${'Authorization: “a;\n\nb '.repeat(count)}”x</pre>`],
      ['open brackets before empty lines', (count: number) => `<pre>${'Authorization: x [;\n\nb '.repeat(count)}</pre>`],
      ['a run of blanks', (count: number) => `<pre>Authorization: a${' '.repeat(count * 10)}b</pre>`],
      ['a run of backslashes', (count: number) => `<pre>Authorization: a${'\\'.repeat(count * 10)}b</pre>`],
      ['empty lines in a joined value', (count: number) => `<pre>Authorization: "a"${'\n'.repeat(count * 10)}+ "b"</pre>`],
      ['open comments', (count: number) => `<pre>${'Authorization: "a" /* // '.repeat(count)}\n${'Authorization: "a" /*\n'.repeat(count)}</pre>`],
      ['comment lines after an operator', (count: number) => `<pre>Authorization: "a" +\n${'// a +\n'.repeat(count)}x</pre>`],
      ['comment lines with headers', (count: number) => `<pre>${'// Authorization: "a"\n'.repeat(count)}</pre>`],
      ['a line of comment marks with a carriage return', (count: number) => `<pre>Authorization: "a"${'.//x'.repeat(count)}\r z\nq</pre>`],
      ['names without a gap', (count: number) => `<p>Authorization: ${'authorization'.repeat(count)}</p>`],
      ['values of many lengths with one beginning', (count: number) => {
        const lengths = Math.round(Math.sqrt(count * 20));
        return `${Array.from({ length: lengths }, (_, index) => `<p>Authorization: ${'z'.repeat(index + 8)}y</p>`).join('')}<p>${'z'.repeat(count * 10)}</p>`;
      }],
      ['open quotes behind a closed string in an attribute', (count: number) => `<p data-authorization='Authorization: "first" + ${'\\"x,'.repeat(count * 2)}'>a</p>`],
      ['equal characters', (count: number) => `<p>Authorization: ${'z'.repeat(count * 20)}</p><p>${'z'.repeat(count * 20)}</p>`],
    ])('takes time in line with the length of the page: %s', (_, markup) => {
      const time = (count: number) => {
        const start = process.cpuUsage();
        scanCheckpointHtml(markup(count)).redact(markup(count), false);
        const { user, system } = process.cpuUsage(start);
        return user + system;
      };
      time(2_000);
      expect(time(32_000)).toBeLessThan(10 * Math.max(time(8_000), 50_000));
    });

    it('takes time in line with the length of a value with quotes after more and more backslashes', () => {
      const time = (quotes: number) => {
        const markup = `<pre>Authorization: Digest ${Array.from({ length: quotes }, (_, index) => `p=${'\\'.repeat(index)}"`).join(' ')}${'x'.repeat(quotes ** 2)}</pre>`;
        const start = process.cpuUsage();
        scanCheckpointHtml(markup);
        const { user, system } = process.cpuUsage(start);
        return user + system;
      };
      time(100);
      expect(time(2_400)).toBeLessThan(60 * Math.max(time(400), 50_000));
    });

    it('takes time in line with the length of the page for open quotes after more and more backslashes', () => {
      const time = (quotes: number) => {
        const markup = `<div>${Array.from({ length: quotes }, (_, index) => `Authorization: ${'\\'.repeat(8 + index)}"x<br>`).join('')}${'y '.repeat(quotes ** 2 / 2)}</div>`;
        const start = process.cpuUsage();
        scanCheckpointHtml(markup);
        const { user, system } = process.cpuUsage(start);
        return user + system;
      };
      time(200);
      // The page is 16 times as long.
      expect(time(2_000)).toBeLessThan(14 * Math.max(time(500), 100_000));
    });

    it('takes time in line with the length of the page for backslashes without a quote', () => {
      const time = (count: number) => {
        const markup = `<p>a<b>token=\\"x</b> ${'\\'.repeat(count)}</p>`;
        const start = process.cpuUsage();
        scanCheckpointHtml(markup);
        const { user, system } = process.cpuUsage(start);
        return user + system;
      };
      time(1_000);
      // The page is 16 times as long.
      expect(time(128_000)).toBeLessThan(40 * Math.max(time(8_000), 5_000));
    });

    it('takes time in line with the length of digits before a value', () => {
      const time = (count: number) => {
        const markup = `<pre>Authorization: ${'1'.repeat(count)}x test-value\ny z</pre>`;
        const start = process.cpuUsage();
        scanCheckpointHtml(markup);
        const { user, system } = process.cpuUsage(start);
        return user + system;
      };
      time(1_000);
      // The page is 16 times as long.
      expect(time(128_000)).toBeLessThan(40 * Math.max(time(8_000), 5_000));
    });

    it.each([
      ['Authorization: ', '('], ['Authorization: ', '\\'], ['authorization=', '('],
    ])('is masked after "%s" and several million times "%s"', (name, opening) => {
      const { result } = scanCheckpointHtml(`<pre>${name}${opening.repeat(9_000_000)}\nx y</pre>`);
      expect(result.value).toMatch(/^<pre>authorization[:=] ?\[REDACTED\]/i);
      expect(result.value.length).toBeLessThan(100);
    });

    it('is masked on a line of several million characters with hyphens', () => {
      const { result } = scanCheckpointHtml(`<pre>Authorization: ${'a-'.repeat(6_000_000)}a\nPublic words</pre>`);
      expect(result.value).toBe('<pre>Authorization: [REDACTED]\nPublic words</pre>');
    });
  });

  it.each(['<button>Copy</button>', '<div>Copy</div>'])('masks an assigned value after %s', async element => {
    const value = 'test-value-after-element';
    for (const file of await writtenFiles(`<code>TOKEN=${element}${value}</code>`, [value])) expect(file).not.toContain(value);
  });

  it.each([String.raw`\u0073`, String.raw`\x73`])('masks a copy that shows the escape %s without its backslash', async escape => {
    const copy = `test-${escape.slice(1)}pelling`;
    const files = await writtenFiles(`<script>TOKEN="test-${escape}pelling";</script><p>Copy ${copy}</p>`, [`Copy ${copy}`]);
    for (const file of files) {
      expect(file).toContain('Copy [REDACTED]');
      expect(file).not.toContain('pelling');
    }
  });

  it('keeps an ordinary word after Basic and its copies', async () => {
    const html = '<h2>Basic Overview</h2><p>Overview</p>';
    expect(await savedDom(html)).toBe(html);
  });

  it('writes 100 scripts that assign quoted JSON with escapes', async () => {
    const markup = Array.from({ length: 100 }, (_, index) => {
      const state = JSON.stringify(Array.from({ length: 200 }, (_item, id) => `https://cdn.example/test-state-${index}%2F${id}.png`));
      return `<script>window.__SESSION__ = ${JSON.stringify(state.replaceAll('/', String.raw`\/`))};</script>`;
    }).join('');
    expect(await savedDom(markup)).not.toContain('test-state-');
  });

  it('compares plus signs in linear time on a page with many question marks', () => {
    const redact = createCheckpointValueRedactor(new Set(['test spaced value']));
    const text = `${'?a+'.repeat(100_000)}&note=test+spaced+value`;
    const start = process.cpuUsage();
    expect(redact(text, false).value.endsWith('note=[REDACTED]')).toBe(true);
    expectCpuTimeBelow(start, 2_000);
  });

  const longEncoded = 'test-long-start-' + 'z'.repeat(20_000) + '%2Ftest-long-end';
  it.each([
    ['no end', `<!-- /?token=${longEncoded} -->`, false],
    ['a separator', `<!-- /?token=${longEncoded}&view=public -->`, true],
    ['the quotes of its attribute', `<a href="/?token=${longEncoded}">Public</a>`, true],
  ])('derives the decoded form of a long URL parameter with %s: %s', (_, markup, derived) => {
    const { credentials } = scanCheckpointHtml(markup);
    const payloads = credentials.map(({ payload }) => payload);
    expect(payloads).toContain(longEncoded);
    expect(payloads.includes(decodeURIComponent(longEncoded))).toBe(derived);
  });

  it('finds decoded values beyond the room of the matcher in one pass', () => {
    const credentials = Array.from({ length: 700 }, (_, index) => ({
      prefix: '', payload: `test-long-${index}-`.padEnd(17_000, 'yz'), matching: 'long' as const, fragments: [],
    }));
    const redact = createCheckpointValueRedactor(new Set(), credentials);
    const text = `${'test-long-'.repeat(100_000)} ${credentials[699]!.payload} Public`;
    redact('Public'.repeat(4_000), false);
    const start = process.cpuUsage();
    const { value } = redact(text, false);
    expectCpuTimeBelow(start, 300);
    expect(value.endsWith(' [REDACTED] Public')).toBe(true);
  });

  it('compares no more long decoded values with a text than can fit in it', () => {
    const credentials = Array.from({ length: 2_000 }, (_, index) => ({
      prefix: '', payload: 'z'.repeat(5_000) + index, matching: 'long' as const, fragments: [],
    }));
    const redact = createCheckpointValueRedactor(new Set(), credentials);
    const text = 'z'.repeat(4_900);
    redact(text, false);
    const start = process.cpuUsage();
    for (let index = 0; index < 100; index++) expect(redact(text, false).redactionCount).toBe(0);
    expectCpuTimeBelow(start, 400);
  });

  // Written with an escape and wide gaps in a script, and with single spaces where the page shows it.
  const spacedValue = 'test only spaced value';
  const spacedCredential = {
    prefix: '', payload: spacedValue.replaceAll(' ', ' '.repeat(500)), matching: 'long' as const, fragments: [],
  };
  it('masks the short text of a long decoded value when the other decoded values fill the matcher', () => {
    const credentials = Array.from({ length: 700 }, (_, index) => ({
      prefix: '', payload: `test-long-${index}-`.padEnd(17_000, 'yz'), matching: 'long' as const, fragments: [],
    }));
    for (const room of [0, 1, 20]) {
      // A last value leaves this much room in the matcher.
      const last = { ...credentials[0]!, payload: 'test-last-'.padEnd(4 * 1024 * 1024 - 246 * 17_000 - room, 'x').slice(0, 17_000) };
      const redact = createCheckpointValueRedactor(new Set(), [...credentials.slice(0, 246), last, ...credentials.slice(246), spacedCredential]);
      expect(redact(`Copy ${spacedValue} Public`, false).value).toBe('Copy [REDACTED] Public');
    }
  });

  it('masks the short text of a decoded value when the values of a page fill the matcher', async () => {
    const script = (name: string, value: string) => `<script>const ${name} = "${value}";</script>`;
    // Each value counts twice, as written and with its backslash escaped.
    const filler = (count: number) => Array.from({ length: count }, (_, index) => script(`token${index}`, `\\x74est-fill-${String(index).padStart(3, '0')}-${'yz'.repeat(6_000)}`)).join('');
    const spaced = script('token', `\\x74est${spacedCredential.payload.slice(4)}`);
    // Small steps in the length of the padding fill the matcher to its last character, and the last page is beyond it.
    for (const [count, padding] of [[168, 5_990], [168, 6_010], [168, 6_030], [168, 6_050], [168, 6_070], [168, 6_090], [168, 6_110], [180, 0]] as const) {
      await rm(root, { recursive: true, force: true });
      await mkdir(root);
      const saved = String(await savedDom(`${filler(count)}${script('tokenPad', 'p'.repeat(padding))}${spaced}<p>${spacedValue}</p><p>Public</p>`));
      expect(saved.slice(saved.lastIndexOf('</script>') + 9)).toBe('<p>[REDACTED]</p><p>Public</p>');
      expect(saved).not.toContain('est-fill-');
    }
  });

  it('finds the same places by hashes as a plain comparison does', () => {
    let state = 11;
    const random = (limit: number) => (state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff) % 65_521 % limit;
    const word = (length: number, letters: number) => Array.from({ length }, () => 'abcd'[random(letters)]).join('');
    let found = 0;
    for (let round = 0; round < 2_000; round++) {
      const letters = 1 + random(4);
      const shared = word(200, letters);
      // Many patterns begin alike, and some are the beginning of others.
      const patterns = Array.from({ length: 1 + random(30) }, () => {
        const start = random(100);
        return random(2) ? shared.slice(start, start + 8 + random(90)) : word(8 + random(60), letters);
      });
      let text = '';
      while (text.length < 400) text += random(3) ? word(1 + random(20), letters) : patterns[random(patterns.length)]!;
      const [from, to] = [random(20), text.length - random(20)];
      const expected = Array.from(text, () => false);
      for (const pattern of patterns) {
        for (let at = text.indexOf(pattern, from); at >= 0 && at + pattern.length <= to; at = text.indexOf(pattern, at + 1)) {
          expected.fill(true, at, at + pattern.length);
        }
      }
      const ranges: Array<{ start: number; end: number }> = [];
      compileCheckpointForms(patterns)(text, from, to, ranges);
      const covered = Array.from(text, () => false);
      for (const { start, end } of ranges) covered.fill(true, start, end);
      expect(covered).toEqual(expected);
      found += ranges.length;
    }
    expect(found).toBeGreaterThan(2_000);
  });

  it('compares text that repeats the start of many long values in linear time', () => {
    const credentials = Array.from({ length: 700 }, (_, index) => ({
      prefix: '', payload: 'z'.repeat(17_000) + index, matching: 'long' as const, fragments: [],
    }));
    const redact = createCheckpointValueRedactor(new Set(['test-form-value'.repeat(280_000)]), credentials);
    const start = process.cpuUsage();
    expect(redact('z'.repeat(1024 * 1024), false).redactionCount).toBe(0);
    expectCpuTimeBelow(start, 2_000);
    expect(redact(`Public ${'z'.repeat(17_100)}699 Public`, false).value).toBe(`Public ${'z'.repeat(100)}[REDACTED] Public`);
  });

  it('masks many long values that share a repeating beginning', async () => {
    const html = Array.from({ length: 18 }, (_, index) => `<script>TOKEN=${JSON.stringify(String.raw`x\n%20`.repeat(8_774) + index)};</script>`).join('');
    expect(await savedDom(html)).toBe('<script>TOKEN=[REDACTED]</script>'.repeat(18));
  });

  // Together the values of a page have five million characters, more than the matcher holds.
  const valueText = (index: number) => `v${String(index).padStart(3, '0')}${'0123456789abcdefghijklmnopqrstuvwxy'.repeat(1_714)}`.slice(0, 60_000);
  const spelled = (part: string) => (value: string) => value.replace(/.{40}/g, `$&${part}`);
  const asWritten = (value: string) => value;
  it.each<[string, (value: string) => string, (value: string) => string]>([
    ['a Bearer value that ends in an equals sign', value => `${value}=`, value => `<p>Bearer ${value}</p>`],
    ['a Bearer value that ends in other signs', value => `${value}~-+/`, value => `<p>Bearer ${value}</p>`],
    ['an encoded pair after Basic', value => Buffer.from(`user:${value}`).toString('base64').slice(0, 60_000), value => `<p>Authorization: Basic ${value}</p>`],
    ['authorization in typographic quotes', asWritten, value => `<p>authorization=“${value}”</p>`],
    ['authorization in typographic quotes with escapes', spelled('+a%2F\\/'), value => `<p>authorization=“${value}”</p>`],
    ['a token in typographic quotes with escapes', spelled('+a%2F\\/'), value => `<p>token=“${value}”</p>`],
    ['a token in a script with escapes', spelled('%2F\\/'), value => `<script>token="${value}";</script>`],
    ['a token in a script with blanks and escapes', spelled('\\/'), value => `<script>token = "${value}";</script>`],
    ['a token inside a script string', asWritten, value => `<script>x="token=\\"${value}\\"";</script>`],
    ['authorization in a script with escapes', spelled('%2F\\/'), value => `<script>authorization="${value}";</script>`],
    ['authorization in a link with escapes', spelled('+a%2F'), value => `<a href="/a?authorization=${value}&amp;b=1">x</a>`],
    ['a password control', asWritten, value => `<input type="password" value="${value}">`],
  ])('saves a page with five million characters of %s', async (_, shape, form) => {
    const values = Array.from({ length: Math.ceil(5_000_000 / shape(valueText(0)).length) }, (__, index) => shape(valueText(index)));
    const copy = values.at(-1)!;
    const saved = String(await savedDom(`${values.map(form).join('')}<p>Copy ${copy} Public</p>`, [valueText(0)]));
    expect(saved.length).toBeLessThan(20_000);
    expect(saved.endsWith('<p>Copy [REDACTED] Public</p>')).toBe(true);
    expect(saved).not.toMatch(/v\d{3}0123|0123456789|MDEyMzQ1|IzNDU2/);
  });

  it('masks nine control values of 1 MiB each', async () => {
    const values = Array.from({ length: 9 }, (_, index) => String(index).repeat(1024 * 1024));
    expect(await savedDom(`<p>Copy ${values[8]} Public</p>`, values)).toBe('<p>Copy [REDACTED] Public</p>');
  });

  it.each(['token', 'password', 'authorization'])('finds the short value after a %s name of any length', async name => {
    const long = `${name}_${'a'.repeat(4 * 1024 * 1024)}`;
    expect(await savedDom(`<!--${long}=test--><p>${long}=test</p>`)).toBe(`<!--${long}=[REDACTED]--><p>${long}=[REDACTED]</p>`);
  });

  it('writes nothing and says why when the short values of a page exceed the matcher', async () => {
    const write = vi.spyOn(store, 'writeArtifact');
    const page = (count: number) => Array.from({ length: count }, (_, index) => `<!--${index}_${'a'.repeat(1_024 - 12)}_token=test-->`).join('');
    expect(await savedDom(page(4_000))).not.toContain('=test');
    await rm(root, { recursive: true, force: true });
    await mkdir(root);
    write.mockClear();
    const error = await savedDom(page(4_200)).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      code: 'E_CHECKPOINT_CAPTURE_FAILED', retryable: false,
      message: 'The page holds more short secret values than Probe can mask in one checkpoint, so nothing was written. Show less of this data on the page, then create the checkpoint again.',
      cause: { message: 'Checkpoint values exceed the redaction matcher limit' },
    });
    expect(write).not.toHaveBeenCalled();
    await expectCheckpointFilesAbsent(root, store.getCheckpointPaths('run_example', 'form'));
  });

  it.each(['"', "'", '`', String.raw`\"`])('compares a long URL parameter that ends at the quote %s', async quote => {
    const value = 'test-long-start-' + 'z'.repeat(20_000) + 'test-long-end';
    expect(await filesWithCopy(`<script>fetch(${quote}/next?token=${value}${quote});</script>`, value)).toEqual([]);
  });

  it('compares long decoded values when the page holds more of them than the matcher', async () => {
    const values = Array.from({ length: 60 }, (_, index) => `test-long-${index}-` + 'z'.repeat(30_000));
    const markup = values.map(value => `<script>TOKEN="${value.replace('t', String.raw`\u0074`)}";</script>`).join('');
    const elements = values.map(text => ({ text }));
    await capture({
      domSnapshot: async () => markup + values.map(value => `<p>${value}</p>`).join(''),
      accessibilitySnapshot: async () => values.map(value => `- paragraph: ${value}`).join('\n'),
      layoutSnapshot: async () => ({ elements }),
      stylesSnapshot: async () => ({ elements }),
    }, { includeStyles: true });
    const paths = store.getCheckpointPaths('run_example', 'form');
    for (const file of [paths.domPath, paths.axPath, paths.layoutPath, paths.stylesPath]) {
      expect(await readFile(path.join(root, file), 'utf8')).not.toContain('test-long-');
    }
  });

  it('ends an assigned value at an element around noscript text: <noscript>&nbsp;<hr></noscript>Public', async () => {
    const value = 'test-value-before-element';
    expect(await filesWithCopy(`<div>TOKEN=${value}<noscript>&nbsp;<hr></noscript>Public</div>`, value)).toEqual([]);
  });

  it.each([
    '<br><noscript>Next</noscript>', '<noscript><br></noscript>Next',
    '<br>Next', '<button>Next</button>', '<div>Next</div>',
    '<div></div>Next', '<button></button>Next', '<hr>Next', '<details></details>Next',
  ])(
    'compares an assigned value without the text right after it, and masks that text too: %s',
    async boundary => {
      const value = 'test-value-before-element';
      expect(await filesWithCopy(`<section>TOKEN=${value}${boundary}</section>`, value)).toEqual([]);
      const { domPath } = store.getCheckpointPaths('run_example', 'form');
      expect(await readCheckpointJson(root, domPath)).not.toContain('Next');
    },
  );

  it.each([16_384, 16_386, 60_000].flatMap(length => [
    { length, delimiter: 'quotes', assignment: (value: string) => `<script>TOKEN="${value}";</script>` },
    { length, delimiter: 'URL separator', assignment: (value: string) => `<a href="/?token=${value}&amp;view=public">Public</a>` },
    { length, delimiter: 'URL separator after a hyphenated name', assignment: (value: string) => `<a href="/?access-token=${value}&amp;view=public">Public</a>` },
    { length, delimiter: 'the end of an element', assignment: (value: string) => `<p>TOKEN=<code>${value}</code></p>` },
  ]))('compares all $length characters delimited by $delimiter', async ({ length, assignment }) => {
    const value = 'test-long-start-' + 'z'.repeat(length - 29) + 'test-long-end';
    expect(value).toHaveLength(length);
    expect(await filesWithCopy(assignment(value), value)).toEqual([]);
    const paths = store.getCheckpointPaths('run_example', 'form');
    for (const file of [paths.domPath, paths.axPath, paths.layoutPath, paths.stylesPath]) {
      const written = await readFile(path.join(root, file), 'utf8');
      expect(written).not.toContain(value.slice(0, 40));
      expect(written).not.toContain(value.slice(-40));
    }
  });

  it.each([
    ['quoted', (first: string, second: string) => `<pre>TOKEN="<b>${first}</b><i>${second}</i>";</pre>`],
    ['unquoted', (first: string, second: string) => `<pre>TOKEN=<b>${first}</b><i>${second}</i></pre>`],
    ['URL', (first: string, second: string) => `<pre>/next?token=<b>${first}</b><i>${second}</i>&amp;view=public</pre>`],
  ])('compares the parts of a long %s value split over elements', async (_, markup) => {
    const parts = ['test-first-part-' + 'y'.repeat(9_000), 'test-second-part-' + 'z'.repeat(9_000)] as const;
    const elements = parts.map(text => ({ text }));
    await capture({
      domSnapshot: async () => markup(...parts),
      accessibilitySnapshot: async () => parts.map(part => `- paragraph: ${part}`).join('\n'),
      layoutSnapshot: async () => ({ elements }),
      stylesSnapshot: async () => ({ elements }),
    }, { includeStyles: true });
    const paths = store.getCheckpointPaths('run_example', 'form');
    for (const file of [paths.domPath, paths.axPath, paths.layoutPath, paths.stylesPath]) {
      expect(await readFile(path.join(root, file), 'utf8')).not.toMatch(/test-(?:first|second)-part/);
    }
  });

  it('finds a prefixed value after a word ending in Bearer', async () => {
    const value = 'ghp_' + 'testValue'.repeat(4);
    const copy = `Copy${value}`;
    const elements = [{ text: copy }];
    await capture({
      domSnapshot: async () => `<p>oneBearer${value}</p><p>${copy}</p>`,
      accessibilitySnapshot: async () => `- paragraph: ${copy}`,
      layoutSnapshot: async () => ({ elements }),
      stylesSnapshot: async () => ({ elements }),
    }, { includeStyles: true });
    const paths = store.getCheckpointPaths('run_example', 'form');
    for (const file of [paths.domPath, paths.axPath, paths.layoutPath, paths.stylesPath]) {
      expect(await readFile(path.join(root, file), 'utf8')).not.toContain(value);
    }
  });

  const inlineState = (count: number, slash: string) => `<script>window.__SESSION__=${JSON.stringify(
    Array.from({ length: count }, (_, id) => ({
      id, slug: `item-${id}`, url: `https://cdn.example/p%2F${id}.png`, at: '2026-01-01T00:00:00+00:00',
    })),
  ).replaceAll('/', slash)}</script>`;

  const stateOfSize = (kib: number, index: number, suffix: string, urls = false) => {
    const url = 'https://images.example/item?key=' + 'test-inline-' + index;
    const pad = urls ? url + '&view=public' : 'test-inline-state-' + index;
    const prefix = `window.__SESSION__={"entry":"`;
    const end = `"}${suffix}`;
    const length = kib * 1024 - prefix.length - end.length;
    return `<script>${prefix}${pad.repeat(Math.ceil(length / pad.length)).slice(0, length)}${end}</script>`;
  };

  it.each([
    ...[407, 900, 1_024, 2_048].flatMap(kib => ['', ';'].map(suffix => ({ kib, suffix, count: 1, urls: false }))),
    { kib: 1_024, suffix: ';', count: 1, urls: true },
    { kib: 25, suffix: ';', count: 42, urls: false },
    { kib: 60, suffix: '', count: 18, urls: false },
  ])('writes $count inline states of $kib KiB with suffix "$suffix" and URLs $urls', async ({ kib, suffix, count, urls }) => {
    const html = Array.from({ length: count }, (_, index) => stateOfSize(kib, index, suffix, urls)).join('');
    const value = 'test-large-page-copy';
    expect(await filesWithCopy(`${html}<p>Bearer ${value}</p>`, value)).toEqual([]);
    const { domPath } = store.getCheckpointPaths('run_example', 'form');
    const dom = await readCheckpointJson<string>(root, domPath);
    expect(dom.match(/<\/script>/g)).toHaveLength(count);
    expect(dom).not.toContain('test-inline-');
  });

  it.each([
    ['script', (state: string) => `<script>window.__SESSION__=${JSON.stringify(state)};</script>`],
    ['attribute', (state: string) => `<i data-session="${state.replaceAll('"', '&quot;')}">Public</i>`],
  ])('writes 18 quoted states of 60 KiB in a %s', async (_, markup) => {
    const entry = (state: number, id: number) => ({
      url: `https://cdn.example/test-state-${state}%2F${id}.png`, at: '2026-01-01T00:00:00+00:00',
    });
    const html = Array.from({ length: 18 }, (_unused, state) => markup(JSON.stringify(
      Array.from({ length: 670 }, (_item, id) => entry(state, id)),
    ))).join('');
    expect(html.length / 18 / 1024).toBeGreaterThan(60);
    const value = 'test-large-page-copy';
    expect(await filesWithCopy(`${html}<p>Bearer ${value}</p>`, value)).toEqual([]);
    const { domPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, domPath)).not.toContain('test-state-');
  });

  it.each<[string, number, () => string]>([
    ['inline JSON with escaped slashes', 208, () => inlineState(2000, '\\/')],
    ['inline JSON', 407, () => inlineState(4000, '/')],
    ['2,000 image addresses', 1676, () => Array.from({ length: 2000 }, (_, index) => {
      const query = [['X-Amz-Security-Token', 'test%2Fpage%2B'.repeat(55) + index], ['X-Amz-Signature', index]];
      return `<img src="https://b.example/i${index}.png?${query.map(pair => pair.join('=')).join('&amp;')}">`;
    }).join('')],
  ])('captures a page with %s of %i KiB and masks its credentials', async (_, size, markup) => {
    const html = markup();
    expect(Math.round(html.length / 1024)).toBe(size);
    const value = 'test-large-page-value';
    expect(await filesWithCopy(`${html}<p>Bearer ${value}</p>`, value)).toEqual([]);
    const { domPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, domPath)).not.toMatch(/item-1|test%2Fpage/);
  });

  it.each([1000, 4000])('records a paragraph of %i joined Bearer prefixes in linear size', async count => {
    const text = 'Bearerabc'.repeat(count);
    const edges = new Set(Array.from({ length: count }, (_, index) => [index * 9, index * 9 + 6]).flat());
    const spans: SnapshotCredentialSpan[] = [];
    snapshotTextRedactions(text, [], edges, { ranges: spans });
    expect(spans.reduce((sum, { start, end }) => sum + end - start, 0)).toBeLessThan(2 * text.length);

    // The last value is split over nodes, and one in the middle is followed by another prefix.
    const [middle, last] = ['test-mid', 'test-end'];
    const split = (value: string) => `Bearer<!---->${value.slice(0, 5)}<b>${value.slice(5)}</b>`;
    const markup = `<p>${'Bearer<!---->abc<!---->'.repeat(count)}${split(middle)}${split(last)}</p>`;
    expect(await filesWithCopy(markup, middle)).toEqual([]);
    expect(await filesWithCopy(markup, last)).toEqual([]);
  });

  it('masks a decoded copy of a percent-encoded URL credential', async () => {
    const value = 'test/markup+credential';
    await capture({
      domSnapshot: async () => `<a href="/next?token=${encodeURIComponent(value)}&amp;view=public">Public</a><p>${value}</p>`,
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text: value }] }, 0),
    });
    const { domPath, layoutPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, domPath)).toBe('<a href="/next?token=[REDACTED]">Public</a><p>[REDACTED]</p>');
    expect(await readCheckpointJson(root, layoutPath)).toEqual({ elements: [{ text: '[REDACTED]' }] });
  });

  it('keeps labels and counts that equal a short assigned value in markup', async () => {
    const labels = ['home', '42', '7', 'Public'];
    await capture({
      domSnapshot: async () => '<a href="/?key=home&amp;session=42" data-state="tokens=7">Public</a>'
        + labels.map(label => `<p>${label}</p>`).join(''),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: labels.map(text => ({ text })) }, 0),
    });
    const { domPath, layoutPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, domPath)).toBe(
      '<a href="/?key=[REDACTED]" data-state="tokens=[REDACTED]">Public</a><p>home</p><p>42</p><p>7</p><p>Public</p>',
    );
    expect(await readCheckpointJson(root, layoutPath)).toEqual({ elements: labels.map(text => ({ text })) });
  });

  it.each([
    ['one attribute', '<a href="/?', '">Public</a>', (index: number) => `token=test${index}&amp;`],
    ['many attributes', '', '<p>Public</p>', (index: number) => `<a href="/?token=test-${index}">x</a>`],
    ['one comment', '<!-- ', ' --><p>Public</p>', (index: number) => `TOKEN=test-${index} `],
  ])('records 1 MiB of assignments in %s in under 3 s of CPU time', async (_, before, after, unit) => {
    const count = Math.ceil(1024 * 1024 / unit(1_000_000).length);
    const html = before + Array.from({ length: count }, (__, index) => unit(1_000_000 + index)).join('') + after;
    const start = process.cpuUsage();
    await capture({
      domSnapshot: async () => html,
      accessibilitySnapshot: async () => '- paragraph: Public', layoutSnapshot: async () => ({ elements: [] }),
    });
    expectCpuTimeBelow(start, 3_000);
  });

  it('masks percent-encoded copies of a sampled value in URLs', async () => {
    const value = 'test pass/w\u00f6rd&100%\u{1f511}';
    const path = `/reset/${encodeURIComponent(value)}/next`;
    const query = `?${new URLSearchParams({ view: 'public', note: value })}#50%25-%ff`;
    const expected = '/reset/[REDACTED]/next?view=public&note=[REDACTED]#50%25-%ff';
    await capture({
      url: () => `http://127.0.0.1${path}${query}`,
      domSnapshot: async () => `<a href="${(path + query).replaceAll('&', '&amp;')}">Public</a>`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(`- link "Public":\n  - /url: ${path}${query}`, [value], 0),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ url: `http://127.0.0.1${path}${query}` }, 0),
    });
    const { domPath, axPath, layoutPath, manifestPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, domPath)).toBe(`<a href="${expected.replace('&', '&amp;')}">Public</a>`);
    expect(await readCheckpointJson(root, axPath)).toEqual({ snapshot: `- link "Public":\n  - /url: "${expected}"` });
    expect(await readCheckpointJson(root, layoutPath)).toEqual({ url: `http://127.0.0.1${expected}` });
    expect((await readCheckpointJson<CheckpointManifest>(root, manifestPath)).url).toBe(`http://127.0.0.1${expected}`);
  });

  it.each([
    ['two spaces', (words: string[]) => words.join('  ')],
    ['line breaks', (words: string[]) => words.join('\n    ')],
    ['no-break spaces', (words: string[]) => words.join('\u00a0')],
    ['invisible characters', (words: string[]) => words.join('\u200b \u00ad')],
    ['encoded line breaks', (words: string[]) => words.join('%0A%20')],
  ])('masks a copy of a long value that is written with %s', async (_, write) => {
    const words = ['test', 'spaced', 'passphrase'];
    const copy = write(words);
    await capture({
      domSnapshot: async () => `<input type="password" value="${words.join(' ')}"><p title="Copy ${copy}">Before ${copy} after</p>`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility('- paragraph: Public', [words.join(' ')], 0),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text: `Before ${copy} after` }] }, 0),
    });
    const { domPath, layoutPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, domPath))
      .toBe('<input type="password" value="[REDACTED]"><p title="Copy [REDACTED]">Before [REDACTED] after</p>');
    expect(await readCheckpointJson(root, layoutPath)).toEqual({ elements: [{ text: 'Before [REDACTED] after' }] });
  });

  it('masks a copy with single spaces of a value that is written with several', () => {
    const redact = createCheckpointValueRedactor(new Set(['test  spaced\n passphrase']));
    expect(redact('Before test spaced passphrase\tafter')).toEqual({ value: 'Before [REDACTED]\tafter', redactionCount: 1 });
    expect(redact('test spaced\n\nother passphrase')).toEqual({ value: 'test spaced\n\nother passphrase', redactionCount: 0 });
  });

  it('scans 1 MiB of uneven spacing in under 500 ms of CPU time', () => {
    const redact = createCheckpointValueRedactor(new Set(['test spaced value']));
    const text = 'test  spaced\u00a0'.repeat(80_000);
    const start = process.cpuUsage();
    const result = redact(`${text}/test  spaced  value`, false);
    expectCpuTimeBelow(start, 500);
    expect(result).toEqual({ value: `${text}/[REDACTED]`, redactionCount: 1 });
  });

  it.each([['escapes', '%41'], ['invalid escapes', '%ff'], ['plus signs', 'a+']])(
    'scans 1 MiB of URL %s in under 500 ms of CPU time', (_, unit) => {
      const value = 'test spaced value';
      const redact = createCheckpointValueRedactor(new Set([value]));
      const text = unit.repeat(Math.ceil(1024 * 1024 / unit.length));
      const start = process.cpuUsage();
      const result = redact(`${text}/${encodeURIComponent(value)}`, false);
      expectCpuTimeBelow(start, 500);
      expect(result).toEqual({ value: `${text}/[REDACTED]`, redactionCount: 1 });
    },
  );

  it('masks a value sampled by one metadata capture in every snapshot', async () => {
    const layoutOnly = 'test-layout-only-value';
    const stylesOnly = 'test-styles-only-value';
    const text = `Copies ${layoutOnly} ${stylesOnly}`;
    await capture({
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text }] }, 0, [layoutOnly]),
      stylesSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text }] }, 0, [stylesOnly]),
    }, { includeStyles: true });
    const paths = store.getCheckpointPaths('run_example', 'form');
    for (const file of [paths.layoutPath, paths.stylesPath]) {
      expect(await readCheckpointJson(root, file)).toEqual({ elements: [{ text: 'Copies [REDACTED] [REDACTED]' }] });
    }
  });

  it('masks credentials in the manifest URL', async () => {
    const query = (value: string) => ['view=public', ['token', value].join('=')].join('&');
    await capture({ url: () => `http://127.0.0.1/reset/${password}?${query('example')}` });
    const { manifestPath } = store.getCheckpointPaths('run_example', 'form');
    expect((await readCheckpointJson<CheckpointManifest>(root, manifestPath)).url)
      .toBe(`http://127.0.0.1/reset/[REDACTED]?${query('[REDACTED]')}`);
  });

  it('masks an application session ID in snapshots that redact sensitive keys', async () => {
    await capture({
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ sessionId: 'test-app-session', text: 'Public' }, 0),
    }, { redactSensitiveSnapshotKeys: true });
    const { layoutPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, layoutPath)).toEqual({ sessionId: '[REDACTED]', text: 'Public' });
  });

  it.each<[string, Partial<CheckpointCaptureSource>]>([
    ['only accessibility reports a sensitive control and layout is not bound to it', {
      domSnapshot: async () => '<p>Public</p>', layoutSnapshot: async () => ({ elements: [{ text: 'Public' }] }),
    }],
  ])('rejects a capture before writing when %s', async (_, source) => {
    const write = vi.spyOn(store, 'writeArtifact');
    await expect(capture(source)).rejects.toMatchObject({ code: 'E_CHECKPOINT_CAPTURE_FAILED' });
    expect(write).not.toHaveBeenCalled();
    await expectCheckpointFilesAbsent(root, store.getCheckpointPaths('run_example', 'form'));
  });

  it('keeps memory growth under 128 MiB while redacting and serializing a 1 MiB value', async () => {
    const value = 'ab'.repeat(512 * 1024);
    const layout = recordCheckpointMetadataRedactions({ elements: [{ text: `Before ${value} Public` }] }, 0);
    const { stringify } = JSON;
    const { join } = Array.prototype;
    globalThis.gc?.();
    const before = process.memoryUsage();
    let samples = 0;
    let peak = 0;
    const sample = () => {
      const usage = process.memoryUsage();
      samples++;
      peak = Math.max(peak, usage.heapUsed - before.heapUsed + usage.arrayBuffers - before.arrayBuffers);
    };
    // Every redacted text is joined and every snapshot is stringified while its scan buffers are still referenced.
    const spies = [
      vi.spyOn(Array.prototype, 'join').mockImplementation(function (this: unknown[], separator) {
        const joined = join.call(this, separator);
        if (joined.length >= 1024) sample();
        return joined;
      }),
      vi.spyOn(JSON, 'stringify').mockImplementation((...args: Parameters<typeof stringify>) => {
        const json = stringify(...args);
        sample();
        return json;
      }),
    ];
    try {
      await capture({
        domSnapshot: async () => `<input type="password" value="${value}"><p>${value}</p>`,
        accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(`- textbox "Password": ${value}`, [value], 0),
        layoutSnapshot: async () => layout,
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(samples).toBeGreaterThan(3);
    expect(peak).toBeLessThan(128 * 1024 * 1024);
  });

  it('rejects a DOM capture with an unattributed live control sample before writing', async () => {
    const write = vi.spyOn(store, 'writeArtifact');
    await expect(capture({
      domSnapshot: async () => new CapturedCheckpointDom('<button>Public</button>', new Map([[8, { start: 0, value: password }]])),
    })).rejects.toMatchObject({ code: 'E_CHECKPOINT_CAPTURE_FAILED' });
    expect(write).not.toHaveBeenCalled();
    await expectCheckpointFilesAbsent(root, store.getCheckpointPaths('run_example', 'form'));
  });

  it.each<[string, string, string]>([
    ['numeric', 'test-&#115;ecret', 'test-secret'],
    ['hexadecimal', 'test-&#x73;ecret', 'test-secret'],
    ['named', 'test&amp;secret', 'test&secret'],
    ['two code point', 'test-&NotEqualTilde;-secret', 'test-\u2242\u0338-secret'],
    ['astral', 'test-&#x1F600;-secret', 'test-\u{1F600}-secret'],
  ])('reads a page with a %s character reference', (_, encoded, value) => {
    // The second page is longer than the tokenizer's input buffer.
    for (const before of ['', 'Public &amp; text '.repeat(8_000)]) {
      const { result, redact } = scanCheckpointHtml(
        `<p>${before}${encoded} Bearer ${bearer}</p><input type=password value="${encoded}"><p>Public</p>`,
      );
      expect(result.value).toBe(`<p>${before}${encoded} Bearer [REDACTED]</p><input type=password value="[REDACTED]"><p>Public</p>`);
      expect(redact(value).value).toBe('[REDACTED]');
    }
  });

  it('reads a page that ends inside a tag', () => {
    const { result, redact } = scanCheckpointHtml(`<title><input type=password value="${password}`);
    expect(result.value).toBe('<title><input[REDACTED]');
    expect(redact(password).value).toBe('[REDACTED]');
    expect(scanCheckpointHtml(`<noscript>TOKEN=<${password}`).result.value).toBe('<noscript>TOKEN=[REDACTED]');
  });

  const savedDom = async (html: string, fieldValues: string[] = []) => {
    await capture({
      domSnapshot: async () => html,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility('- paragraph: Public', fieldValues, 0),
    });
    return readCheckpointJson(root, store.getCheckpointPaths('run_example', 'form').domPath);
  };

  it.each([
    ['a field value wrapped by a line break', '<input name="api_key" value="test-first-half-test-second-half">', '<br>'],
    ['a field value around an empty button', '<input name="api_key" value="test-first-half-test-second-half">', '<button></button>'],
    ['a Bearer value wrapped by a line break', '<p>Bearer test-first-half-test-second-half</p>', '<br>'],
    ['an assigned value wrapped by a line break', '<p>TOKEN=test-first-half-test-second-half</p>', '<br>'],
  ])('masks a copy of %s', async (_, source, separator) => {
    const dom = await savedDom(`${source}<p><code>test-first-half-${separator}test-second-half</code></p>`);
    expect(dom).toContain(`<p><code>[REDACTED]${separator}[REDACTED]</code></p>`);
  });

  it.each([
    ['a Bearer header', 'Bearer test-first-half-', 'test-second-half'],
    ['a token with its own prefix', 'ghp_' + 'testFirst'.repeat(4), 'testSecond'.repeat(4)],
  ])('masks both lines of %s wrapped by a line break', async (_, first, second) => {
    const dom = await savedDom(`<p>${first}<br>${second}</p><p>Public</p>`);
    expect(dom).toMatch(/^<p>(?:Bearer )?\[REDACTED\]<br>\[REDACTED\]<\/p><p>Public<\/p>$/);
  });

  it.each([
    ['<!', 'page', (html: string) => html],
    ['<!', 'srcdoc', (html: string) => `<iframe srcdoc="${html}"></iframe>`],
    ['</', 'page', (html: string) => html],
    ['</', 'srcdoc', (html: string) => `<iframe srcdoc="${html}"></iframe>`],
  ])('masks every value around %s and an astral character in a %s', async (opening, _, wrap) => {
    const page = (value: string) => wrap(`<p>Bearer ${value}${opening}\u{1F600}${value}>${value}</p>`);
    expect(await savedDom(page(bearer))).toBe(page('[REDACTED]'));
  });

  it.each([
    ['begins', 'written', '&test-long-secret', (value: string) => value],
    ['begins', 'encoded', '&test-long-secret', escapeHtml],
    ['ends', 'written', 'test-long-secret&test', (value: string) => value],
    ['ends', 'encoded', 'test-long-secret&test', escapeHtml],
  ])('masks both forms of a value that %s with an ampersand and a name, %s in its field', async (_, _form, value, encode) => {
    const page = (field: string, raw: string, encoded: string) =>
      `<input type="password" value="${field}"><p title="${raw}">${raw}</p><p title="${encoded}">${encoded}</p><p>Public</p>`;
    expect(await savedDom(page(encode(value), value, escapeHtml(value)), [value]))
      .toBe(page('[REDACTED]', '[REDACTED]', '[REDACTED]'));
  });

  it.each([
    ['page', (html: string) => html],
    ['srcdoc', (html: string) => `<iframe srcdoc="${escapeHtml(html)}"></iframe>`],
  ])('masks a quoted value after two equals signs and an astral attribute name in a %s', async (_, wrap) => {
    const html = wrap(`<p \u{1F600}=="Bearer ${bearer}">Public</p>`);
    const dom = await savedDom(html);
    expect(dom).not.toContain(bearer);
    expect(dom).toBe(html.replace(bearer, '[REDACTED]'));
  });

  it('refuses a page with one equals sign after an astral attribute name', () => {
    expect(() => scanCheckpointHtml('<p \u{1F600}="Public">Public</p>')).toThrow('Invalid checkpoint HTML attribute span');
  });

  it('masks a value with the ampersand and name after it', async () => {
    expect(await savedDom('<p>token=test-secret&te</p><p>Bearer pass</p><p>test-secret&tepass z</p>'))
      .toBe('<p>token=[REDACTED]</p><p>Bearer [REDACTED]</p><p>[REDACTED] z</p>');
  });

  it('accepts a page with two low surrogates in a row', () => {
    const html = '<p>\uDC00\uDC00</p>';
    expect(scanCheckpointHtml(html).result).toEqual({ value: html, redactionCount: 0 });
  });

  it.each([
    ['the header token inside a long encoded value', `<p>API_TOKEN=Bearer%20test-short-token%20${'z'.repeat(20_000)}</p>`, 'test-short-token'],
    ['a short value with many encoded spaces inside', `<!-- TOKEN=test${'%20'.repeat(1_025)}1 -->`, 'test   1'],
    ['a value with many encoded spaces beside values that fill the matcher',
      `${Array.from({ length: 4_400 }, (_, index) => `<i data-key="${'z'.repeat(995)}${index + 10_000}"></i>`).join('')}<i data-key="test${'%20'.repeat(1_025)}compact-value"></i>`,
      'test compact-value'],
  ])('masks a separate copy of %s', async (_, markup, value) => {
    for (const file of await writtenFiles(`${markup}<p>${value}</p><p>Public</p>`, [value, 'Public'])) {
      expect(file).toContain('Public');
      expect(file).not.toContain(value);
    }
  });

  it('leaves single letters readable beside a one-letter value with many encoded spaces', async () => {
    for (const file of await writtenFiles(`<p>TOKEN=a${'%20'.repeat(1_100)}</p><p>banana</p>`, ['banana'])) {
      expect(file).toContain('banana');
    }
  });

  it.each([
    ['<p>x</p><p>token=a&amp;key="</p>', '<p>x</p><p>token=[REDACTED]</p>'],
    ['<style>input[type="password"]:focus{top:0}</style><b>focus</b>', '<style>input[type="password"]:focus{top:0}</style><b>focus</b>'],
    ['<script>const h = {"Authorization":"syntheticsecret","Accept":"text/html"};</script>', '<script>const h = {"Authorization":"[REDACTED]","Accept":"text/html"};</script>'],
    ['<script>const h = {"Authorization":"syntheticsecret","Accept.Type":"text/html"};</script>', '<script>const h = {"Authorization":"[REDACTED]","Accept.Type":"text/html"};</script>'],
    ['<script>const h = {"Authorization":"syntheticsecret","Accept\\"Type":"text/html"};</script>', '<script>const h = {"Authorization":"[REDACTED]","Accept\\"Type":"text/html"};</script>'],
    ...['input[type="password"]:default{top:0}', '.x-token:root{top:0}', '.x { --token: 12345; }', '.x{--token:Inter4;--b:1}', '[data-token]:unknown-state(2),\nb{top:0}'].flatMap(rule =>
      [`<style>${rule}</style>`, `<p>a</p><style>${rule}</style><p>b</p>`].map(page => [page, page])),
    ...['<div style="--my-token: 12px; color: red">x</div>', '<div style="color:red; --x-token: 12345; top:0">x</div>', '<noscript><p style="--token:0.5rem">x</p></noscript>'].map(page => [page, page]),
    ['<p>.x { --token: a1b2c3d4 }</p><style>b{top:0}</style>', '<p>.x { --token: [REDACTED] }</p><style>b{top:0}</style>'],
    ['<script>const name = "password"; const value = "Show this";</script><p>Show this</p>', '<script>const name = "password"; const value = "Show this";</script><p>Show this</p>'],
    ['<p>Password: test-value-99</p><p>Copy test-value-99cookie]: id=test-cookie-12</p>', '<p>Password: [REDACTED]</p><p>Copy [REDACTED]cookie]: [REDACTED]</p>'],
    ['<script>const token = getToken();\nfunction getToken(){}</script>', '<script>const token = getToken();\nfunction getToken(){}</script>'],
    ...[
      '<script>var t={email:!0,password:!0,range:!0};function f(){return 1}</script>', '<script>switch(x){case "password": return show(field, "step-12");}</script>',
      '<script>const s = {user: null, token: localStorage.getItem("t"), theme: "dark"};</script>', '<script>s = {\n  // the login\n  token: token, user: user,\n  password: this.form.password\n}</script>',
      '<script>f({password:function(e){return e.x+"abc-12345"},b:2})</script>', '<script>const {token:e,password:t}=n;run(e)</script>', '<script>const f = token => parse(token, 1), g = 1;</script>',
      '<script>i.type = show ? "password" : "text"; j = a ? b.token : c.id</script>', '<script>s = "Password: " + pw + " is wrong";</script>', '<script>s = `token: ${token}, user: ${user}`;</script>',
      '<script>s = `<b>${t({token:a,b:"x"})}</b>`;</script>', `<script>s = '<td>Token:</td><td>' + t;</script>`, '<script>x({cookie:document.cookie,b:"a=b"})</script>', '<p>a</p><script>x({token:a,b:c})</script><p>b</p>',
      '<script>x.token = base64Token;\ny()</script>', '<button onclick="login({password: pw.value, user: u.value}); go(1)">x</button>', `<div x-data="{password:!0,show:!1,user:'a'}">x</div>`, '<script>a = b / 2; r = /["\'/]token:/; x({token:a,b:c})</script>',
    ].map(page => [page, page]),
    ['<script>x({token: abc12345xyz, b: 1})</script>', '<script>x({token: [REDACTED], b: 1})</script>'], ['<script>x({token:e||"test-secret",b:1})</script>', '<script>x({token:[REDACTED],b:1})</script>'],
    ['<script>x({pwd:abc12345xyz})</script>', '<script>x({pwd:[REDACTED]})</script>'], ['<script>x([{b:1,token:e||"test-secret"}])</script>', '<script>x([{b:1,token:[REDACTED]}])</script>'],
    ['<script>x({password: decode("test-value-1") , b: 1})</script>', '<script>x({password: [REDACTED] , b: 1})</script>'], ['<script>type = a ? "token" : "test-value-1";</script>', '<script>type = a ? "token" : "[REDACTED]";</script>'],
    ['<script type="application/json">{"id":7,"token":12345678,"theme":"dark"}</script>', '<script type="application/json">{"id":7,"token":[REDACTED],"theme":"dark"}</script>'],
    [String.raw`<script>s = "{\"token\":12345678,\"theme\":\"dark\"}";</script>`, String.raw`<script>s = "{\"token\":[REDACTED],\"theme\":\"dark\"}";</script>`],
    [`<div data-x='{"session_id":12345,"user":"A"}'>x</div>`, `<div data-x='{"session_id":[REDACTED],"user":"A"}'>x</div>`],
    ['<div data-x="[{&quot;token&quot;:12345},{&quot;user&quot;:&quot;A&quot;}]">x</div>', '<div data-x="[{&quot;token&quot;:[REDACTED]},{&quot;user&quot;:&quot;A&quot;}]">x</div>'],
    [`<div data-x='{token:12345,user:1}'>12 users</div>`, `<div data-x='{token:[REDACTED],user:1}'>12 users</div>`],
    [`<p>{"token":<b>123</b>,"user":"A"}</p><!--{"token":12345,"user":"A"}-->`, `<p>{"token":<b>[REDACTED]</b>,"user":"A"}</p><!--{"token":[REDACTED],"user":"A"}-->`],
    ...[
      '<script>const name="password", value="Show this hint";</script><p>Show this hint</p>', '<style>auth-token:defined, button {font:inherit}</style>', '<style>x-token:not(.a) > b,\ni:hover{top:0}</style>',
    ].map(page => [page, page]),
    [`<script>el.innerHTML='<p>Token: abc12345</p><p>Status:</p><b>Ready</b>'</script>`, `<script>el.innerHTML='<p>Token: [REDACTED]</p><p>Status:</p><b>Ready</b>'</script>`],
    [String.raw`<script>s = "<td>Token: abc12345<\/td><td>Ready<\/td>"</script>`, String.raw`<script>s = "<td>Token: [REDACTED]<\/td><td>Ready<\/td>"</script>`],
    ['<script type="text/template"><p>Token: expired</p><p>Status</p></script>', '<script type="text/template"><p>Token: [REDACTED]</p><p>Status</p></script>'],
    ['<script>if(a)/"/.test(b)&&c();x({token:d,user:e});y({password:f,g:h})</script>', '<script>if(a)/"/.test(b)&&c();x({token:d,user:e});y({password:f,g:h})</script>'],
    ...['r=i++/2', 'r=x.in/2', 'r=a[0]--/2', 'r=++i/2'].map(code => `<script>${code};u="a/b";x({token:d,user:e});y({password:f,g:h})</script>`).map(page => [page, page]),
    [`<script>s='<p>Token: <code>abc12345xyz</code> ok</p>'</script>`, `<script>s='<p>Token: <code>[REDACTED]</code> ok</p>'</script>`],
    ['<script>if (isReady) /token:test-value-1/.test(input);</script>', '<script>if (isReady) /token:[REDACTED]/.test(input);</script>'],
    ['<script type="application/json">{"token":12345.6789,"user":"A"}</script>', '<script type="application/json">{"token":[REDACTED],"user":"A"}</script>'],
    ['<script>x({token:.5,password:1.25,b:f(a).c/2})</script>', '<script>x({token:.5,password:1.25,b:f(a).c/2})</script>'],
    ['<script type="text/yaml">password: hunter\nuser: ann</script>', '<script type="text/yaml">password: [REDACTED]\nuser: ann</script>'],
    [String.raw`<script>s = "\"token:abc12345"; t = "cookie:"; f(1)</script>`, String.raw`<script>s = "\"token:[REDACTED]"; t = "cookie:"; f(1)</script>`],
    ['<script>s = "token: test,value;1 b"; // password: test,2</script>', '<script>s = "token: [REDACTED] b"; // password: [REDACTED]</script>'],
    ['<p>password = required</p><b>required</b>', '<p>password = required</p><b>required</b>'],
    ['<p>Password: test-value-99</p><p>Copy test-value-99cookie: id=test-cookie-12</p>', '<p>Password: [REDACTED]</p><p>Copy [REDACTED]cookie: [REDACTED]</p>'],
    ['<p>Password: test-value-99</p><p>Copy test-value-99Bearer test-token-12</p>', '<p>Password: [REDACTED]</p><p>Copy [REDACTED]Bearer [REDACTED]</p>'],
  ])('masks only the values of %j, also when it is read again', (page, expected) => {
    const read = (html: string) => {
      const credentials: CheckpointTextCredential[] = [];
      return redactCheckpointHtml(html, new Set(), undefined, credentials, (values, texts) => createCheckpointValueRanges(values, texts, { literalMarkers: true })).value;
    };
    expect(read(page)).toBe(expected);
    expect(read(expected)).toBe(expected);
  });

  it.each([
    ['<p>pwd="token=" test-value-1</p>', /test-value-1/], [`<p>pwd='secret=' ready test-value-1</p>`, /ready|test-value-1/], ['<p>pwd="api_key="test-value-1 test-value-2</p>', /test-value-/],
  ])('reads a name inside the value of another name in %j', (page, value) => {
    expect(redactCheckpointHtml(page, new Set(), undefined, []).value).not.toMatch(value);
  });

  it.each([
    ['<script>const headers = { Authorization: "Bearer " + token };\nfetch("/api/orders");\nsetTitle("Order summary");</script>'], ['<script>h={Authorization:t}; open("/api/orders", "Order summary");</script>'],
    ['<script>h = {Authorization: token, url: "/api/orders", title: "Order summary"}</script>'], ['<script>send("Authorization: Bearer " + token);\nopen("/api/orders", "Order summary")</script>'],
    ['<script>h.Authorization = "Bearer " + token\nopen("/api/orders", "Order summary")</script>'], [`<button onclick='go({Authorization: "Bearer " + token}, "/api/orders", "Order summary")'>x</button>`],
    ['<script>headers.Authorization = token; document.title = "Order summary"; a.href = "/api/orders";</script>'], ['<script>send("Authorization: Bearer ", "Order summary", "/api/orders", 3)</script>'],
    ['<pre><b>Authorization</b>: <i>"Bearer "</i> + token };\nfetch(<i>"/api/orders"</i>, <i>"Order summary"</i>);</pre>'],
  ])('keeps the strings of later statements readable beside the header in %j', page => {
    for (const rest of ['<h1>Order summary</h1><a href="/api/orders">Orders</a>', ...(page.endsWith('</script>') ? [' <b>Orders</b> <a href="/api/orders">Order summary</a>'] : [])]) {
      const { value } = redactCheckpointHtml(page + rest, new Set(), undefined, [], (values, texts) => createCheckpointValueRanges(values, texts, { literalMarkers: true }));
      expect(value.slice(-rest.length)).toBe(rest);
    }
  });

  it.each([
    ['<script>h = { Authorization: "Bearer " + "test-value-1" }; x("later")</script>'], ['<script>h = { Authorization: "Token " +\n  // the key\n  f(a, "test-value-1") };</script>'],
    ['<script>h = { Authorization: new\nString("test-value-1") };</script>'], ['<script>send("Authorization: Token " + "test-value-1");</script>'], ['<script>h = {Authorization: t}; g = {Authorization: "Token " + "test-value-1"}</script>'],
    ['<script type="text/yaml">Authorization: Digest a="x", b="test-value-1"</script>'], ['<script>// Authorization: Token "x", "test-value-1"</script>'], ['<script>send("Authorization: Token ", "test-value-1", "later")</script>'], ['<script>h.Authorization = ("Token " + a) + "test-value-1";</script>'],
    ['<pre>curl -H "Authorization: Digest\n  a="x", b="test-value-1""</pre>'], ['<pre>Authorization: "Digest\n  a=\'x\', b=\'test-value-1\'"</pre>'],
    ['<script>h = {Authorization: "Bearer " + t, client_secret: "test-value-1"}</script>'], ['<p>Authorization: Digest a="x", b="test-value-1"</p>'], ['<p>Authorization: Digest a="x"; b="test-value-1"</p>'],
  ])('masks the copy of a string that belongs to the header in %j', page => {
    const credentials: CheckpointTextCredential[] = [];
    redactCheckpointHtml(page, new Set(), undefined, credentials);
    expect(createCheckpointValueRedactor(new Set(), credentials, { literalMarkers: true })('Copy test-value-1 ready').value).toBe('Copy [REDACTED] ready');
  });

  it.each([
    [`<script>h = {Authorization: 'Basic ' + Buffer.from(u + ':' + p).toString('base64')}</script>`], [`<script>headers['Authorization'] = 'Basic ' + Buffer.from(u + ':' + p).toString('base64');</script>`],
    [`<pre>headers: { Authorization: 'Basic ' + Buffer.from('user:pass').toString('base64') }</pre>`], [`<pre>req.headers.authorization = 'Basic ' + Buffer.from('user:pass').toString('base64')</pre>`],
    ["<pre>Authorization: `Basic ${Buffer.from('user:pass').toString('base64')}`</pre>"], [`<pre><b>Authorization</b>: <i>'Basic '</i> + Buffer.from(<i>'user:pass'</i>).toString(<i>'base64'</i>)</pre>`],
    [`<script>h = {Authorization: 'HMAC ' + createHmac('sha256', key).update(body, 'latin1').digest('base64')}</script>`],
  ])('keeps the name of an encoding readable beside the header in %j', page => {
    const rest = '<img src="data:image/png;base64,iVBORw0KGgo="><p>Sent as base64 text, sha256 and latin1</p>';
    const { value } = redactCheckpointHtml(page + rest, new Set(), undefined, [], (values, texts) => createCheckpointValueRanges(values, texts, { literalMarkers: true }));
    expect(value.slice(-rest.length)).toBe(rest);
  });

  it.each([
    '{"authorization_endpoint":"https://login.example.test/common/","issuer":"login.example.test"}', '{authorizationUrl:"https://login.example.test/common/"}', '{"authorizationStatus":"Sign in"}', '{authorizationURL: "https://login.example.test/common/"}',
    '{"authorization_servers":["https://login.example.test/common/"]}', '{"token_endpoint":"https://login.example.test/common/","tokenUrl":"https://login.example.test/common/","cookiePolicy":"Sign in"}',
  ])('reads a name that goes on with what it describes as no header in %j', code => {
    const link = '<a href="https://login.example.test/common/">Sign in</a>';
    for (const page of [`<script>c = ${code}</script>`, `<script type="application/json">${code}</script>`, `<pre>${code}</pre>`, `<p>${code.replace(/[{}"[\]]/g, '').replace(':', ': ')}</p>`]) {
      const { value } = redactCheckpointHtml(page + link, new Set(), undefined, [], (values, texts) => createCheckpointValueRanges(values, texts, { literalMarkers: true }));
      expect(value).toBe(page + link);
    }
  });

  it('keeps the strings of later statements readable behind a name that goes on with what it describes', () => {
    const link = '<a href="https://login.example.test/common/">Sign in</a>';
    const { value } = redactCheckpointHtml(`<script>const p = "test?authorization_endpoint="; const domain = "login.example.test";</script>${link}`, new Set(), undefined, [], (values, texts) => createCheckpointValueRanges(values, texts, { literalMarkers: true }));
    expect(value.slice(-link.length)).toBe(link);
  });

  it.each([
    'authorizationToken', 'authorizationHeader', 'authorization_header_value', 'authorizationKey', 'authorization_code', 'authorizationCredentials', 'authorizationPassword', 'authorization2', 'X-Authorization-Secret', 'urlAuthorization', 'endpoint_authorization',
  ])('masks the value of a name that goes on and holds a secret: %s', name => {
    for (const page of [`<script>c = {"${name}":"test-value-1"}</script>`, `<p>${name}: test-value-1</p>`, `<p>${name}=test-value-1</p>`]) {
      const { value } = redactCheckpointHtml(`${page}<i>Copy test-value-1</i>`, new Set(), undefined, [], (values, texts) => createCheckpointValueRanges(values, texts, { literalMarkers: true }));
      expect(value).not.toContain('test-value-1');
    }
  });

  it('masks a credential inside the value of a name that goes on with what it describes', () => {
    const page = '<script>c = {authorizationUrl:"https://login.example.test/?access_token=test-value-1", authorizationStatus: "Bearer test-value-2", authorization_endpoint: f, Authorization: "ApiKey test-value-3"}</script><p>authorization_endpoint=test-value-4</p>';
    expect(redactCheckpointHtml(page, new Set(), undefined, []).value).not.toContain('test-value-');
  });

  it.each([
    [`h = {Authorization: 'Bearer ' + localStorage.getItem('access_token')}`, 'access_token'], ['h = {Authorization: `Bearer ${getCookie("session-id")}`}', 'session-id'], [`h.Authorization = 'Bearer ' + tokens['access_token'];`, 'access_token'],
    ['h = {Authorization: `Bearer ${process.env["API_TOKEN"]}`}', 'API_TOKEN'], ['h.Authorization = opts.token;', 'opts.token'], ['h = {Authorization: authHeader}', 'authHeader'], ['h = {Authorization: await getHeader(user), ok: 1}', 'getHeader'],
    [`switch (g) { case 'authorization_code': { f('code_verifier does not match'); } }`, 'code_verifier does not match'], ['c = {ACCESS_TOKEN: "access_token", MSI_SECRET: "MSI_SECRET"}', 'access_token or MSI_SECRET'], [`const jwt = require('jsonwebtoken');`, 'jsonwebtoken'],
    ['c = {token: crypto.randomBytes(32).toString("base64url")}', 'crypto.randomBytes'], ['c = {secret: createHash("sha256").update(x)}', 'createHash'],
  ])('keeps a word of the code readable in the text beside %j', (code, word) => {
    for (const page of [`<script>${code}</script>`, `<pre>${code}</pre>`]) {
      const rest = `<p>Set ${word} first</p>`;
      const { value } = redactCheckpointHtml(page + rest, new Set(), undefined, [], (values, texts) => createCheckpointValueRanges(values, texts, { literalMarkers: true }));
      expect(value.slice(-rest.length)).toBe(rest);
    }
  });

  it.each([
    ['<script>c = {token: f("base64", "test-value-1")}</script>'], ['<script>c = {token: f("test-value-1").toString("base64")}</script>'], ['<pre>c = {token: f("test-value-1").toString("base64")}</pre>'], [`<p>csrf = require('x') || 'test-value-1'</p>`], [`<p>csrf = require('test-value-1')</p>`], [`<script>switch (h) { case 'Authorization: test-value-1': f(); }</script>`],
  ])('masks a value beside the name of an encoding or a module in its place in %j', page => {
    expect(redactCheckpointHtml(page, new Set(), undefined, []).value).not.toContain('test-value-1');
  });

  it.each([
    [`<script>h = {Authorization: 'Bearer ' + getItem('test-value-1')}</script>`], [`<script>h = {Authorization: 'Token ' + sign(key, 'test-value-1')}</script>`], ['<script>h = {Authorization: f(x, test1value)}; "test-value-1"; g = {token: "test-value-1"}</script>'],
    ['<pre>{Authorization: test-value-1}</pre>'], ['<p>Authorization: test-value-1;</p>'], ['<script>c = {ACCESS_TOKEN: "test-value-1"}</script>'],
  ])('masks the copy of a value between words of the code in %j', page => {
    const credentials: CheckpointTextCredential[] = [];
    redactCheckpointHtml(page, new Set(), undefined, credentials);
    expect(createCheckpointValueRedactor(new Set(), credentials, { literalMarkers: true })('Copy test-value-1 ready').value).toBe('Copy [REDACTED] ready');
  });

  it.each([['strings', `<script>x("Authorization="+"a"${',"b"'.repeat(60_000)})</script>`], ['commas', `<pre>x "Authorization: a"${','.repeat(200_000)}</pre>`]])('reads a header before a long list of %s in linear time', (_name, page) => {
    const started = process.cpuUsage();
    redactCheckpointHtml(page, new Set(), undefined, []);
    expectCpuTimeBelow(started, 2_000);
  });

  it('keeps a page whose short values after pwd do not all fit the matcher', () => {
    const credentials = Array.from({ length: 4_200 }, (_, index) => ({ prefix: `${index}_${'x'.repeat(1_010)}_pwd =`, payload: 't3st', fragments: [] }));
    expect(createCheckpointValueRedactor(new Set(), credentials, { literalMarkers: true })('t3st').value).toBe('[REDACTED]');
  });

  it('masks a property name that is the credential of a header, and keeps schemes, header names and parameters', () => {
    const credentials: CheckpointTextCredential[] = [];
    redactCheckpointHtml('<p>Authorization: ApiKey test-key-name-1</p><p>Authorization: EG1-HMAC-SHA256 client_token="test-value-22"</p>', new Set(), undefined, credentials);
    const redact = createCheckpointValueRedactor(new Set(), credentials, { literalMarkers: true });
    expect(redact('test-key-name-1', false, true)).toEqual({ value: '[REDACTED]', redactionCount: 1 });
    expect(redact('%74est-key-name-1', false, true)).toEqual({ value: '[REDACTED]', redactionCount: 1 });
    for (const name of ['ApiKey', 'EG1-HMAC-SHA256', 'Authorization', 'client_token', '%41piKey']) expect(redact(name, false, true).value).toBe(name);
  });

  it('keeps a page whose short values after a colon do not all fit the matcher', () => {
    const credentials = Array.from({ length: 4_200 }, (_, index) => ({ prefix: `${index}_${'x'.repeat(1_010)}_token:`, payload: 't3st', fragments: [] }));
    const redact = createCheckpointValueRedactor(new Set(), [...credentials, { prefix: 'token=', payload: 'ab12', fragments: [] }], { literalMarkers: true });
    expect(redact('Copy token=ab12 ready').value).toBe('Copy token=[REDACTED] ready');
    expect(redact('t3st').value).toBe('[REDACTED]');
  });
});
