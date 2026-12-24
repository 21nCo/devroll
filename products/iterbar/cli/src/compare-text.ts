/** Orders strings by UTF-16 code unit, the same on every host and locale. */
export function compareText(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}
