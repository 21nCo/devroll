import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';

const scripts = import.meta.dirname;
const packages = resolve(scripts, '../..');
const family = ['dev', 'probe', 'harness', 'review', 'tools', 'cli'];
const installedPackage = (project, name) => join(project, 'node_modules', '@devroll', name);

const bundledNpm = resolve(dirname(process.execPath), process.platform === 'win32'
  ? 'node_modules/npm/bin/npm-cli.js'
  : '../lib/node_modules/npm/bin/npm-cli.js');
const npmCli = process.env.PROBEFN_NPM_CLI ?? (existsSync(bundledNpm) ? bundledNpm : undefined);
const pnpmCli = /pnpm/i.test(process.env.npm_execpath ?? '') && /\.[cm]?js$/i.test(process.env.npm_execpath ?? '')
  ? process.env.npm_execpath
  : undefined;

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
      NODE_PATH: '',
      NODE_OPTIONS: '',
      DEVROLL_LAUNCHER_CWD: undefined,
      DEVROLL_LAUNCHER_VERSION: undefined,
      npm_config_ignore_scripts: 'true',
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    },
  });
}

const npm = (args, cwd) => npmCli ? run(process.execPath, [npmCli, ...args], cwd) : run('npm', args, cwd);

async function packFamily(directory) {
  const packs = new Map();
  for (const name of family) {
    const source = join(packages, name);
    const args = ['pack', '--json', '--pack-destination', directory];
    const output = pnpmCli ? run(process.execPath, [pnpmCli, ...args], source) : run('pnpm', args, source);
    const packed = JSON.parse(output);
    assert.equal(packed.name, `@devroll/${name}`);
    packs.set(name, { ...packed, tarball: join(directory, basename(packed.filename)) });
  }
  return packs;
}

async function install(project, names, packs, devDependencies = {}) {
  await mkdir(project);
  await writeFile(join(project, 'package.json'), JSON.stringify({ private: true, type: 'module', devDependencies }));
  npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', ...names.map(name => packs.get(name).tarball)], project);
  for (const name of names) {
    const directory = installedPackage(project, name);
    assert.equal(await realpath(directory), directory, `${name} must be installed from its tarball`);
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    assert.equal(manifest.name, packs.get(name).name);
    assert.equal(manifest.version, packs.get(name).version);
    assert.equal(manifest.version, packs.get('probe').version, `${name} must share Probe's version`);
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const range of Object.values(manifest[field] ?? {})) {
        assert.doesNotMatch(range, /^(?:workspace|file|link):/, `${manifest.name} has a local ${field} entry`);
      }
    }
    const source = JSON.parse(await readFile(join(packages, name, 'package.json'), 'utf8'));
    for (const [dependency, range] of Object.entries(source.dependencies ?? {})) {
      if (range === 'workspace:*') {
        const target = dependency.slice('@devroll/'.length);
        assert(names.includes(target), `Supply the local tarball for ${dependency}`);
        assert.equal(manifest.dependencies[dependency], packs.get(target).version, `${manifest.name} must pin ${dependency}`);
      }
    }
    if (name !== 'cli') assert.equal(manifest.bin, undefined, `${manifest.name} is an SDK`);
  }
}

function assertArchiveContents(packed) {
  const paths = packed.files.map(file => file.path);
  assert.deepEqual(paths.filter(file => /(^|\/)(src|test|scripts)\//.test(file)
    || (file.endsWith('.ts') && !file.endsWith('.d.ts'))), [], `${packed.name} ships only consumer files`);
  return paths;
}

async function runFixture(project, fixture, args = []) {
  const filename = basename(fixture);
  await copyFile(fixture, join(project, filename));
  return run(process.execPath, [filename, ...args], project);
}

export async function verifyDistribution({ browser = false, requireNative = false } = {}) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  assert(major > 22 || (major === 22 && minor >= 13), 'Devroll Probe requires Node >=22.13');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'devroll-probe-distribution-')));
  try {
    const packs = await packFamily(directory);
    const probePaths = assertArchiveContents(packs.get('probe'));
    const cliPaths = assertArchiveContents(packs.get('cli'));
    assert(probePaths.includes('README.md'), '@devroll/probe must ship its README');
    for (const file of ['dist/bin.js', 'dist/devfn.js']) assert(cliPaths.includes(file), `@devroll/cli must ship ${file}`);
    const helperPaths = ['arm64', 'x64'].map(arch => `macos-helper/${arch}/probefn-macos-helper`);
    const packedHelpers = helperPaths.filter(file => probePaths.includes(file));
    if (requireNative || packedHelpers.length) {
      assert.deepEqual(packedHelpers, helperPaths, 'Stage both macOS helpers before packing');
      const entries = helperPaths.map(file => `package/${file}`);
      const listing = run('tar', ['-tvf', packs.get('probe').tarball, ...entries], directory).split('\n');
      for (const entry of entries) {
        const line = listing.find(line => line.trimEnd().endsWith(` ${entry}`)) ?? '';
        assert.match(line, /^-rwxr-xr-x\s/, `${entry} must be packed with mode 0755`);
      }
    }
    assert.deepEqual(probePaths.filter(file => file.startsWith('macos-helper/') && !helperPaths.includes(file)), []);

    const sdk = join(directory, 'sdk');
    await install(sdk, ['dev', 'probe'], packs, { typescript: '^5.8.3', '@types/node': '^22.15.30' });
    const sdkResult = await runFixture(sdk, join(packages, 'probe/test/bare/packed-sdk.mjs'), packedHelpers.length ? ['--native'] : []);
    assert.equal(sdkResult.trim(), 'Packed Probe public entries, declarations and config loader passed');
    process.stdout.write(sdkResult);
    for (const name of ['event-journal', 'scratch']) {
      process.stdout.write(await runFixture(sdk, join(scripts, `installed-${name}-consumer.mjs`)));
    }
    await copyFile(join(packages, 'probe/test/bare/consumer.mts'), join(sdk, 'consumer.mts'));
    process.stdout.write(run(process.execPath, ['node_modules/typescript/bin/tsc', '--strict', '--skipLibCheck', '--noEmit',
      '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2023', 'consumer.mts'], sdk));

    const cli = join(directory, 'cli');
    await install(cli, family, packs, process.env.PROBEFN_PLAYWRIGHT_VERSION
      ? { playwright: process.env.PROBEFN_PLAYWRIGHT_VERSION }
      : {});
    process.stdout.write(run(process.execPath, [join(scripts, 'installed-cli-consumer.mjs'), cli], cli));
    if (browser) process.stdout.write(await runFixture(cli, join(scripts, 'installed-browser-consumer.mjs')));

    const audit = JSON.parse(npm(['audit', '--omit=dev', '--json'], cli));
    assert.equal(audit.metadata?.vulnerabilities?.total, 0, 'Expected a clean production audit');
    console.log(JSON.stringify({ passed: true, packedPackages: packs.size, productionAudit: audit.metadata.vulnerabilities }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  assert(args.every(arg => ['--browser', '--require-native'].includes(arg)), 'Usage: node verify-distribution.mjs [--browser] [--require-native]');
  await verifyDistribution({ browser: args.includes('--browser'), requireNative: args.includes('--require-native') });
}
