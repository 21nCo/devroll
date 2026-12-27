import { accessSync, constants, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createProbefnError } from '../contracts/errors.js';

const HELPER_NAME = 'probefn-macos-helper';

/** The architectures the package ships a helper for, by Node's `process.arch` name. */
const SHIPPED_ARCHITECTURES = ['arm64', 'x64'] as const;

export interface ResolveMacosHelperOptions {
  /** Directory that holds `macos-helper/<arch>/probefn-macos-helper`. Default: the package root this module ships in. */
  packageRoot?: string;
  /** The root this module runs from; only a test sets it. */
  moduleRoot?: string;
  arch?: string;
  platform?: string;
  /** Fallback executable when no packaged helper is usable. Takes precedence over `PROBEFN_MACOS_HELPER`. */
  override?: string;
  /** Decides alone whether a helper file is usable, without reading the disk; only a test sets it. */
  fileExists?: (file: string) => boolean;
}

/** Both `src/core` and `dist/core` are two levels below the @devroll/probe package root. */
function defaultPackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
}

/** A regular file the current user may execute, following symbolic links. Any error while looking counts as not usable. */
function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Picks an executable helper for this macOS architecture from the package root. If none is usable, a path in
 * `override` or `PROBEFN_MACOS_HELPER` can supply a locally built helper. Throws `E_CONFIG_INVALID` if
 * neither lookup yields an executable file.
 */
export function resolveMacosHelperPath(options: ResolveMacosHelperOptions = {}): string {
  const isUsable = options.fileExists ?? isExecutableFile;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const shipped = (SHIPPED_ARCHITECTURES as readonly string[]).includes(arch);
  const root = options.packageRoot ?? options.moduleRoot ?? defaultPackageRoot();
  const packaged = path.join(root, 'macos-helper', arch, HELPER_NAME);
  if (platform === 'darwin' && shipped && isUsable(packaged)) return packaged;

  const override = options.override ?? process.env.PROBEFN_MACOS_HELPER;
  if (override) {
    const file = path.resolve(override);
    if (!isUsable(file)) {
      const reason = !options.fileExists && existsSync(file) ? 'is not an executable file' : 'does not exist';
      throw createProbefnError({ code: 'E_CONFIG_INVALID', message: `PROBEFN_MACOS_HELPER points at ${file}, which ${reason}.`, retryable: false });
    }
    return file;
  }
  if (platform !== 'darwin') {
    throw createProbefnError({ code: 'E_CONFIG_INVALID', message: `The macOS helper runs only on macOS (this is ${platform}).`, retryable: false });
  }
  if (!shipped) {
    throw createProbefnError({ code: 'E_CONFIG_INVALID', message: `No macOS helper is packaged for architecture '${arch}' (expected ${SHIPPED_ARCHITECTURES.join(' or ')}).`, retryable: false });
  }
  throw createProbefnError({ code: 'E_CONFIG_INVALID', message: `The macOS helper for ${arch} is missing or not an executable file (looked in ${packaged}). Set PROBEFN_MACOS_HELPER to a locally built probefn-macos-helper.`, retryable: false });
}
