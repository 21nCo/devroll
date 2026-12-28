/** The first `major.minor.patch` in a CLI's `--version` output. */
export function parseVersion(text: string): string | null {
  return /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1] ?? null;
}

export function meetsVersionFloor(version: string, floor: string): boolean {
  const actual = version.split(".").map(Number);
  const wanted = floor.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (actual[index] ?? 0) - (wanted[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}
