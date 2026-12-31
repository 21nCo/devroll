import { appendRedaction, type RedactionRange } from '../storage/index.js';

/** The shortest pattern that `compileCheckpointForms` can find. */
export const FORM_START_LENGTH = 8;

const FACTOR = 0x5bd1e995;
const addCode = (hash: number, code: number) => (Math.imul(hash, FACTOR) + code) | 0;
const factorPower = (exponent: number) => {
  let power = 1;
  for (let square = FACTOR, rest = exponent; rest; rest >>>= 1, square = Math.imul(square, square)) {
    if (rest & 1) power = Math.imul(power, square);
  }
  return power;
};

/**
 * Find any number of patterns by their hashes alone. The hash of each part of a text comes from the hashes of the text
 * up to its two ends. The longest pattern at a position is found by a binary search over the lengths of all patterns:
 * each pattern leaves its beginning at the shorter lengths that lead to its own, with the longest pattern that starts it.
 * Two texts with one hash mask too much.
 */
export function compileCheckpointForms(patterns: readonly string[]) {
  const ordered = [...patterns].sort((left, right) => left.length - right.length);
  const lengths = [...new Set(ordered.map(({ length }) => length))];
  const powers = lengths.map(factorPower);
  const known = lengths.map(() => new Map<number, number>());
  const starts = new Set<number>();
  /** The search for one text, whose first `count` lengths have a hash. Every search takes the same way through all lengths. */
  const longestOf = (count: number, hashOf: (index: number) => number) => {
    let longest = 0;
    for (let low = 0, high = lengths.length - 1; low <= high;) {
      const middle = (low + high) >> 1;
      const found = middle < count ? known[middle]!.get(hashOf(middle)) : undefined;
      if (found === undefined) high = middle - 1;
      else {
        longest = found;
        low = middle + 1;
      }
    }
    return longest;
  };
  // The hashes of the beginnings of one pattern, at the lengths that occur.
  const beginnings = new Int32Array(lengths.length);
  const beginning = (index: number) => beginnings[index]!;
  for (const pattern of ordered) {
    let hash = 0;
    let own = 0;
    for (let index = 0; index < pattern.length;) {
      hash = addCode(hash, pattern.charCodeAt(index++));
      if (index === FORM_START_LENGTH) starts.add(hash);
      if (index === lengths[own]) beginnings[own++] = hash;
    }
    // The last of them is the pattern itself.
    for (let low = 0, high = lengths.length - 1; low <= high;) {
      const middle = (low + high) >> 1;
      if (middle >= own) {
        high = middle - 1;
        continue;
      }
      // Every pattern that can start this beginning is shorter, so it is already known.
      if (middle === own - 1) known[middle]!.set(beginnings[middle]!, pattern.length);
      else if (!known[middle]!.has(beginnings[middle]!)) known[middle]!.set(beginnings[middle]!, longestOf(middle + 1, beginning));
      low = middle + 1;
    }
  }
  const startPower = factorPower(FORM_START_LENGTH);
  return (text: string, from: number, to: number, matches: RedactionRange[]) => {
    // The hashes of the text up to each position, from the first start of a pattern on. Most texts have none.
    let base = 0;
    let upTo: Int32Array | undefined;
    let start = 0;
    const partHash = (index: number) => {
      return (upTo![start - base + lengths[index]!]! - Math.imul(upTo![start - base]!, powers[index]!)) | 0;
    };
    let hash = 0;
    let fitting = lengths.length;
    for (let index = from; index < to; index++) {
      hash = addCode(hash, text.charCodeAt(index));
      start = index + 1 - FORM_START_LENGTH;
      if (start < from) continue;
      if (start > from) hash = (hash - Math.imul(startPower, text.charCodeAt(start - 1))) | 0;
      if (!starts.has(hash)) continue;
      if (!upTo) {
        base = start;
        upTo = new Int32Array(to - base + 1);
        for (let next = base; next < to; next++) upTo[next - base + 1] = addCode(upTo[next - base]!, text.charCodeAt(next));
      }
      // The room gets smaller from one start to the next.
      while (fitting && lengths[fitting - 1]! > to - start) fitting--;
      const length = longestOf(fitting, partHash);
      if (length) appendRedaction(matches, { start, end: start + length });
    }
  };
}
