import { spawn } from 'node:child_process';
import { Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolvePlaywrightCli } from '../../browser-runner/index.js';
import { createProbefnError } from '../../contracts/index.js';
import type { CliIo } from '../index.js';

const SUPPORTED_BROWSERS = ['chromium', 'firefox', 'webkit'];
// Installer options passed through to Playwright: --with-deps installs the system libraries a CI runner or container needs.
const INSTALLER_FLAGS = ['--with-deps', '--dry-run'];

/**
 * Install the browser revision used by the Devroll browser runner.
 * Returns the installer's exit code.
 */
export async function runBrowsersCommand(args: string[], { cwd, io, signal }: { cwd: string; io: CliIo; signal?: AbortSignal }): Promise<number> {
  if (args[0] !== 'install') {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: 'Usage: devroll probe browsers install [--with-deps] [--dry-run] [chromium|firefox|webkit]',
      retryable: false,
    });
  }
  // The installer prints text; the global --json option is accepted and has no other effect here.
  const rest = args.slice(1).filter(arg => arg !== '--json');
  const flags = rest.filter(arg => INSTALLER_FLAGS.includes(arg));
  const browsers = rest.filter(arg => !INSTALLER_FLAGS.includes(arg));
  const unknownOption = browsers.find(arg => arg.startsWith('-'));
  if (unknownOption !== undefined) {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: `Unknown option ${unknownOption}. Supported options: ${INSTALLER_FLAGS.join(', ')}.`,
      retryable: false,
    });
  }
  const unknown = browsers.find(browser => !SUPPORTED_BROWSERS.includes(browser));
  if (unknown !== undefined) {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: `Unknown browser ${unknown}. Use one of: ${SUPPORTED_BROWSERS.join(', ')}.`,
      retryable: false,
    });
  }
  const playwrightCli = resolvePlaywrightCli();
  signal?.throwIfAborted();
  const child = spawn(process.execPath, [playwrightCli, 'install', ...flags, ...(browsers.length > 0 ? browsers : ['chromium'])], {
    cwd,
    ...(signal ? { signal } : {}),
    stdio: ['inherit', io.stdout === process.stdout ? 'inherit' : 'pipe', io.stderr === process.stderr ? 'inherit' : 'pipe'],
  });
  const status = new Promise<number>((resolve, reject) => {
    child.on('error', error => { if (!signal?.aborted || error.name !== 'AbortError') reject(error); });
    child.once('close', code => resolve(code ?? 1));
  });
  const [code] = await Promise.all([status, forwardOutput(child.stdout, io.stdout), forwardOutput(child.stderr, io.stderr)]);
  return code;
}

function forwardOutput(source: Readable | null, target: NodeJS.WritableStream): Promise<void> | undefined {
  if (!source) return;
  return pipeline(source, new Writable({
    write(chunk, _encoding, callback) { target.write(chunk, callback); },
  }));
}
