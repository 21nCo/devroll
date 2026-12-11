import { chmod, open, readFile, rename, rm } from "node:fs/promises";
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

/** Creates and flushes a file exclusively, removing it if the write, flush or close fails. */
export async function writeNewFile(path: string, data: string | Uint8Array, mode = 0o644): Promise<void> {
  const handle = await open(path, "wx", mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(path, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Flushes a directory entry change where the platform and filesystem support it. */
export async function syncDirectory(directory: string): Promise<void> {
  let handle;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch (error) {
    // The rename remains atomic on filesystems that cannot open or fsync a directory.
    if (!["EISDIR", "EPERM", "EACCES", "EINVAL", "ENOTSUP", "EBADF"].includes((error as NodeJS.ErrnoException | null)?.code ?? "")) throw error;
  } finally {
    await handle?.close();
  }
}

export function daemonFile(directory: string, owner: DaemonFileOwner) {
  const path = join(directory, "daemon.json");

  return {
    async publish(info: { readonly token: string }): Promise<void> {
      const data = `${JSON.stringify(info, null, 2)}\n`;
      const staged = await owner.stage(data, MODE);
      try {
        // The creation mode is narrowed by umask. The token file must be exactly owner read-write.
        await chmod(staged.path, MODE);
        await rename(staged.path, path);
      } catch (error) {
        await staged.cleanup();
        throw error;
      }
      await owner.syncDirectory(directory);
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
      if (owner.tokenFromInfo(json) !== token) return;
      await owner.removeFile(path);
      await owner.syncDirectory(directory);
    },
  };
}
