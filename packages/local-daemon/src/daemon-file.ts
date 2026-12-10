import { chmod, link, lstat, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MODE = 0o600;

export interface StagedDaemonFile {
  readonly path: string;
  cleanup(): Promise<void>;
}

/**
 * An existing exclusive owner (such as Iterbar's store lock) may replace metadata left by its previous holder.
 * Its staging file must be on the same filesystem as daemon.json.
 */
export interface DaemonFileOwner {
  stage(data: string, mode: number): Promise<StagedDaemonFile>;
  removeFile(path: string): Promise<void>;
  syncDirectory(directory: string): Promise<void>;
  tokenFromInfo(info: unknown): string | undefined;
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

const unsupportedDirectorySync = new Set(["EISDIR", "EPERM", "EACCES", "EINVAL", "ENOTSUP", "EBADF"]);

async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!unsupportedDirectorySync.has((error as NodeJS.ErrnoException | null)?.code ?? "")) throw error;
  }
}

async function stageFile(directory: string, data: string): Promise<StagedDaemonFile> {
  const staging = await mkdtemp(join(directory, ".daemon-"));
  const path = join(staging, "daemon.json");
  const cleanup = () => rm(staging, { recursive: true, force: true });
  try {
    await writeFile(path, data, { flag: "wx", mode: MODE, flush: true });
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
  return { path, cleanup };
}

export function daemonFile(name: string, directory: string, owner?: DaemonFileOwner) {
  const path = join(directory, "daemon.json");
  const sync = owner?.syncDirectory ?? syncDirectory;
  const occupied = () => Object.assign(
    new Error(`${name} daemon file already exists at ${path}; stop the daemon before starting another`),
    { code: "EEXIST" },
  );

  return {
    async checkAvailable(): Promise<void> {
      if (owner) return;
      try {
        await lstat(path);
      } catch (error) {
        if (hasCode(error, "ENOENT")) return;
        throw error;
      }
      throw occupied();
    },

    async publish(info: { readonly token: string }): Promise<void> {
      const data = `${JSON.stringify(info, null, 2)}\n`;
      const staged = await (owner ? owner.stage(data, MODE) : stageFile(directory, data));
      try {
        // The creation mode is narrowed by umask. The token file must be exactly owner read-write.
        await chmod(staged.path, MODE);
        if (owner) await rename(staged.path, path);
        else await link(staged.path, path);
      } catch (error) {
        await staged.cleanup();
        if (!owner && hasCode(error, "EEXIST")) throw occupied();
        throw error;
      }
      if (!owner) await staged.cleanup();
      await sync(directory);
    },

    async remove(token: string): Promise<void> {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if (hasCode(error, "ENOENT")) return;
        throw error;
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return;
      }
      const currentToken = owner ? owner.tokenFromInfo(json) : (json as { token?: unknown } | null)?.token;
      if (currentToken !== token) return;
      if (owner) await owner.removeFile(path);
      else await rm(path, { force: true });
      await sync(directory);
    },
  };
}
