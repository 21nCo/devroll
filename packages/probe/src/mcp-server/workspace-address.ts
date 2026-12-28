import { fileURLToPath, pathToFileURL } from 'node:url';
import { workspacePath, WorkspacePathError } from '@devroll/dev/config';
import { createProbefnError } from '../contracts/errors.js';

const openedSchemes: ReadonlySet<string> = new Set(['http:', 'https:', 'file:', 'data:', 'about:']);

/** Whether a session can start from this address again. A browser's error page or a blob address is gone with its page. */
export function canReopenAddress(value: string): boolean {
  return openedSchemes.has(URL.parse(value)?.protocol ?? '');
}

/** The address an agent tool may open: a local file only inside the workspace, by its canonical path. */
export async function verifyWorkspaceAddress(workspace: string, value: string): Promise<string> {
  const url = URL.parse(value);
  // An address without a scheme is checked once it is resolved against the open page.
  if (url === null) return value;
  if (!openedSchemes.has(url.protocol)) throw refused(`Agent tools open http, https, file, data and about addresses, not ${url.protocol}`);
  if (url.protocol !== 'file:') return value;
  let filename: string;
  try { filename = fileURLToPath(url); }
  catch { throw refused('File URL is not a valid workspace path.'); }
  const canonical = await workspacePath(workspace, filename, 'File URL', { kind: 'file' }).catch((error: unknown) => {
    throw error instanceof WorkspacePathError ? refused(error.message) : error;
  });
  const verified = pathToFileURL(canonical);
  verified.search = url.search;
  verified.hash = url.hash;
  return verified.href;
}

function refused(message: string) {
  return createProbefnError({ code: 'E_CONFIG_INVALID', message });
}
