import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { defaultStateDir, trustProject } from '@devroll/dev/config';

export function configEnvironment(root: string) {
  return { ...process.env, XDG_STATE_HOME: path.join(root, 'test-state') };
}

export async function trustConfig(root: string, file = 'config.mjs') {
  const workspace = await realpath(root);
  const env = configEnvironment(root);
  await trustProject(workspace, path.join(workspace, file), defaultStateDir(env));
  return env;
}
