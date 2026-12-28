/** A device or inode number, or the text that stands for one a JavaScript number cannot hold exactly. Compare numbers of one form only. */
type FileNumber = number | bigint | string;
export interface FileIdentity { dev: FileNumber; ino: FileNumber }

/**
 * Whether two looks name the same file. Some Node versions on Windows report device 0 for a
 * file looked up by its path and the real device for an open file, so there a 0 says nothing.
 */
export function sameFile(left: FileIdentity, right: FileIdentity, platform: NodeJS.Platform = process.platform): boolean {
  if (left.ino !== right.ino) return false;
  return left.dev === right.dev || (platform === "win32" && (Number(left.dev) === 0 || Number(right.dev) === 0));
}

/** A file's identity as text, equal for a look by path and a look at the open file. On Windows it leaves the device out (see `sameFile`). */
export function fileIdentityKey(info: FileIdentity, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? String(info.ino) : `${info.dev}:${info.ino}`;
}
