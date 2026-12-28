/**
 * Whether a path starts with a letter and a colon. Windows reads that as a drive, so it is refused on every system.
 * A name such as `a:b` cannot be told apart from it; a colon later in a name is no drive.
 */
export function startsWithDrive(value: string): boolean {
  return /^[a-z]:/i.test(value);
}
