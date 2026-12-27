import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { isProbefnError } from '../../src/contracts/errors.js';

import { resolveMacosHelperPath } from '../../src/core/macos-helper-path.js';

const root = path.resolve('/test-package');
const present = () => true;

describe('resolveMacosHelperPath', () => {
  it('picks the binary by architecture', () => {
    expect(resolveMacosHelperPath({ packageRoot: root, arch: 'arm64', platform: 'darwin', override: '', fileExists: present }))
      .toBe(path.join(root, 'macos-helper', 'arm64', 'probefn-macos-helper'));
    expect(resolveMacosHelperPath({ packageRoot: root, arch: 'x64', platform: 'darwin', override: '', fileExists: present }))
      .toBe(path.join(root, 'macos-helper', 'x64', 'probefn-macos-helper'));
  });

  it('resolves the staged helper from the package root when running from source', () => {
    const found = resolveMacosHelperPath({ arch: 'arm64', platform: 'darwin', override: '', fileExists: present });
    expect(found).toBe(path.join(path.resolve(import.meta.dirname, '../..'), 'macos-helper', 'arm64', 'probefn-macos-helper'));
  });

  it('looks for the packaged helper only inside the installed package root', () => {
    const seen: string[] = [];
    const installed = path.resolve('/test-project/node_modules/@devroll/probe');
    expect(() => resolveMacosHelperPath({
      moduleRoot: installed, arch: 'arm64', platform: 'darwin', override: '',
      fileExists: file => { seen.push(file); return false; },
    })).toThrow(/missing/);
    expect(seen).toEqual([path.join(installed, 'macos-helper', 'arm64', 'probefn-macos-helper')]);
  });

  it('uses the packaged binary before an override or the environment', () => {
    const packaged = path.join(root, 'macos-helper', 'arm64', 'probefn-macos-helper');
    const fileExists = vi.fn((file: string) => file === packaged);
    vi.stubEnv('PROBEFN_MACOS_HELPER', '/test/env-helper');
    try {
      const options = { packageRoot: root, arch: 'arm64', platform: 'darwin', fileExists };
      expect(resolveMacosHelperPath({ ...options, override: '/test/custom-helper' })).toBe(packaged);
      expect(resolveMacosHelperPath(options)).toBe(packaged);
      expect(fileExists.mock.calls).toEqual([[packaged], [packaged]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('tries an explicit fallback before the environment when the packaged helper is missing', () => {
    const packaged = path.join(root, 'macos-helper', 'arm64', 'probefn-macos-helper');
    const override = path.resolve('test-custom-helper');
    const environment = path.resolve('test-env-helper');
    const fileExists = vi.fn((file: string) => file === override || file === environment);
    vi.stubEnv('PROBEFN_MACOS_HELPER', 'test-env-helper');
    try {
      const options = { packageRoot: root, arch: 'arm64', platform: 'darwin', fileExists };
      expect(resolveMacosHelperPath({ ...options, override: 'test-custom-helper' })).toBe(override);
      expect(resolveMacosHelperPath(options)).toBe(environment);
      expect(() => resolveMacosHelperPath({ ...options, override: '' })).toThrow(/missing/);
      expect(fileExists.mock.calls).toEqual([[packaged], [override], [packaged], [environment], [packaged]]);
      expect(() => resolveMacosHelperPath({ ...options, override: 'test-missing-helper' }))
        .toThrow(/PROBEFN_MACOS_HELPER points at .*test-missing-helper, which does not exist/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps the override available on other platforms', () => {
    expect(resolveMacosHelperPath({ override: '/test/custom-helper', platform: 'linux', fileExists: present })).toBe(path.resolve('/test/custom-helper'));
  });

  it('refuses an override that does not exist with E_CONFIG_INVALID', () => {
    try {
      resolveMacosHelperPath({ override: '/test/mistyped-helper', fileExists: () => false });
      throw new Error('expected a refusal');
    } catch (error) {
      expect(isProbefnError(error) && error.code).toBe('E_CONFIG_INVALID');
    }
  });

  it('refuses other platforms, other architectures and a missing binary with E_CONFIG_INVALID', () => {
    const attempts = [
      { packageRoot: root, arch: 'arm64', platform: 'linux', fileExists: present },
      { packageRoot: root, arch: 'ia32', platform: 'darwin', fileExists: present },
      { packageRoot: root, arch: 'arm64', platform: 'darwin', fileExists: () => false },
    ];
    for (const options of attempts) {
      try {
        resolveMacosHelperPath({ ...options, override: '' });
        throw new Error('expected a refusal');
      } catch (error) {
        expect(isProbefnError(error) && error.code).toBe('E_CONFIG_INVALID');
      }
    }
  });
});
