import { appendRedaction, type RedactionRange } from '../storage/index.js';

type ReadCodeUnit = (index: number) => number;

// Store one index entry per chunk and regenerate escaped chunks on demand.
// JSON escapes are matched literally, including at partial escape boundaries
// in the surrounding text, without decoding or rewriting the snapshot.
const CHUNK_SIZE = 1024;

export function compileLiteralCheckpointPattern(value: string) {
  return compileTwoWayPattern(value.length, () => index => value.charCodeAt(index),
    (text, start) => text.startsWith(value, start));
}

/** The shortest pattern that `compileAnchoredCheckpointPatterns` can find. */
export const FORM_ANCHOR_LENGTH = 64;
// Repeated text can match the start of a form at every position, so the comparisons have a limit.
const MAX_COMPARED_CHUNKS_PER_CHUNK = 32;

/** Find many long patterns in one pass: look their first characters up by a rolling hash, then compare the rest. */
export function compileAnchoredCheckpointPatterns(patterns: readonly string[]) {
  const next = (hash: number, code: number) => (Math.imul(hash, 31) + code) | 0;
  const byAnchor = new Map<number, string[]>();
  let oldest = 1;
  for (let index = 0; index < FORM_ANCHOR_LENGTH; index++) oldest = Math.imul(oldest, 31);
  for (const pattern of patterns) {
    let hash = 0;
    for (let index = 0; index < FORM_ANCHOR_LENGTH; index++) hash = next(hash, pattern.charCodeAt(index));
    const candidates = byAnchor.get(hash);
    if (candidates) candidates.push(pattern);
    else byAnchor.set(hash, [pattern]);
  }
  for (const candidates of byAnchor.values()) candidates.sort((left, right) => left.length - right.length);
  return (text: string, from: number, to: number, matches: RedactionRange[]) => {
    let remaining = MAX_COMPARED_CHUNKS_PER_CHUNK * Math.ceil((to - from) / CHUNK_SIZE);
    let hash = 0;
    for (let index = from; index < to; index++) {
      hash = next(hash, text.charCodeAt(index));
      const start = index + 1 - FORM_ANCHOR_LENGTH;
      if (start < from) continue;
      if (start > from) hash = (hash - Math.imul(oldest, text.charCodeAt(start - 1))) | 0;
      let end = start;
      for (const pattern of byAnchor.get(hash) ?? []) {
        if (pattern.length > to - start) break; // The candidates after it are at least as long.
        let offset = 0;
        do {
          if (--remaining < 0) throw new Error('Checkpoint values exceed the redaction matcher limit');
          if (!text.startsWith(pattern.slice(offset, offset + CHUNK_SIZE), start + offset)) break;
          offset += CHUNK_SIZE;
        } while (offset < pattern.length);
        if (offset >= pattern.length) end = Math.max(end, start + pattern.length);
      }
      if (end > start) appendRedaction(matches, { start, end });
    }
  };
}

/** The shortest pattern that `compileCheckpointForms` can find. */
const FORM_START_LENGTH = 8;

/**
 * Find any number of patterns by their hashes alone. The hash of each part of a text comes from the hashes of the text
 * up to its two ends. The longest pattern at a position is found by a binary search over the lengths of all patterns:
 * each pattern leaves its beginning at the shorter lengths that lead to its own, with the longest pattern that starts it.
 * Two texts with one hash mask too much.
 */
export function compileCheckpointForms(patterns: readonly string[]) {
  const FACTOR = 0x5bd1e995;
  const ordered = [...patterns].sort((left, right) => left.length - right.length);
  const lengths = [...new Set(ordered.map(({ length }) => length))];
  const known = lengths.map(() => new Map<number, number>());
  const starts = new Set<number>();
  const powers = new Int32Array((lengths.at(-1) ?? 0) + 1);
  powers[0] = 1;
  for (let index = 1; index < powers.length; index++) powers[index] = Math.imul(powers[index - 1]!, FACTOR);
  const readHashes = (text: string, from: number, to: number, upTo: Int32Array) => {
    for (let index = 0; index < to - from; index++) upTo[index + 1] = (Math.imul(upTo[index]!, FACTOR) + text.charCodeAt(from + index)) | 0;
  };
  const hashAt = (upTo: Int32Array, start: number, length: number) => (upTo[start + length]! - Math.imul(upTo[start]!, powers[length]!)) | 0;
  const longestAt = (upTo: Int32Array, start: number, room: number) => {
    let longest = 0;
    for (let low = 0, high = lengths.length - 1; low <= high;) {
      const middle = (low + high) >> 1;
      const found = lengths[middle]! > room ? undefined : known[middle]!.get(hashAt(upTo, start, lengths[middle]!));
      if (found === undefined) high = middle - 1;
      else {
        longest = found;
        low = middle + 1;
      }
    }
    return longest;
  };
  const own = new Int32Array(powers.length);
  for (const pattern of ordered) {
    readHashes(pattern, 0, pattern.length, own);
    starts.add(own[FORM_START_LENGTH]!);
    for (let low = 0, high = lengths.length - 1; low <= high;) {
      const middle = (low + high) >> 1;
      const length = lengths[middle]!;
      if (length > pattern.length) {
        high = middle - 1;
        continue;
      }
      // Every pattern that can start this beginning is shorter, so it is already known.
      if (length === pattern.length) known[middle]!.set(own[length]!, length);
      else if (!known[middle]!.has(own[length]!)) known[middle]!.set(own[length]!, longestAt(own, 0, length));
      low = middle + 1;
    }
  }
  return (text: string, from: number, to: number, matches: RedactionRange[]) => {
    if (to - from < FORM_START_LENGTH) return;
    const upTo = new Int32Array(to - from + 1);
    readHashes(text, from, to, upTo);
    for (let start = 0; start + FORM_START_LENGTH <= to - from; start++) {
      const length = starts.has(hashAt(upTo, start, FORM_START_LENGTH)) ? longestAt(upTo, start, to - from - start) : 0;
      if (length) appendRedaction(matches, { start: from + start, end: from + start + length });
    }
  };
}

export function compileEscapedCheckpointPattern(value: string) {
  const chunks: Array<{ start: number; end: number; offset: number }> = [];
  const buckets: number[] = [];
  let length = 0;
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + CHUNK_SIZE, value.length);
    // JSON.stringify treats paired and lone surrogates differently.
    if (value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff
      && value.charCodeAt(end) >= 0xdc00 && value.charCodeAt(end) <= 0xdfff) end++;
    chunks.push({ start, end, offset: length });
    length += JSON.stringify(value.slice(start, end)).length - 2;
    while (buckets.length * CHUNK_SIZE < length) buckets.push(chunks.length - 1);
    start = end;
  }
  if (length === value.length) return undefined;

  const makeReader = (): ReadCodeUnit => {
    // A search can restart at the same split after inspecting one unit in
    // the neighboring chunk. Keep both so those short attempts reuse them.
    const empty = { offset: -1, end: -1, escaped: '' };
    let current = empty;
    let previous = empty;
    return (index) => {
      if (index < current.offset || index >= current.end) {
        const last = current;
        if (index >= previous.offset && index < previous.end) {
          current = previous;
        } else {
          // A bucket intersects at most two chunks because each nonfinal
          // chunk contributes at least CHUNK_SIZE escaped code units.
          let chunkIndex = buckets[Math.floor(index / CHUNK_SIZE)]!;
          const next = chunks[chunkIndex + 1];
          if (next && next.offset <= index) chunkIndex++;
          const { start, end, offset } = chunks[chunkIndex]!;
          const escaped = JSON.stringify(value.slice(start, end));
          current = { offset, end: offset + escaped.length - 2, escaped };
        }
        previous = last;
      }
      return current.escaped.charCodeAt(index - current.offset + 1);
    };
  };

  return compileTwoWayPattern(length, makeReader, (text, start) => {
    for (const chunk of chunks) {
      const escaped = JSON.stringify(value.slice(chunk.start, chunk.end)).slice(1, -1);
      if (!text.startsWith(escaped, start + chunk.offset)) return false;
    }
    return true;
  });
}

// The two-way search uses a critical factorization of the pattern. Its two
// halves determine safe shifts and let periodic matches reuse a known prefix.
function maximalSuffix(length: number, makeReader: () => ReadCodeUnit, order: number) {
  const left = makeReader();
  const right = makeReader();
  let suffix = -1;
  let candidate = 0;
  let offset = 1;
  let period = 1;
  while (candidate + offset < length) {
    const difference = order * (right(candidate + offset) - left(suffix + offset));
    if (difference < 0) {
      candidate += offset;
      offset = 1;
      period = candidate - suffix;
    } else if (difference > 0) {
      suffix = candidate++;
      offset = period = 1;
    } else if (offset === period) {
      candidate += period;
      offset = 1;
    } else offset++;
  }
  return { split: suffix + 1, period };
}

function compileTwoWayPattern(
  length: number,
  makeReader: () => ReadCodeUnit,
  matchesAt: (text: string, start: number) => boolean,
) {
  const left = makeReader();
  const right = makeReader();
  const anchor = String.fromCharCode(...Array.from({ length: Math.min(length, 32) }, (_, index) => left(index)));
  const tail = String.fromCharCode(...Array.from({ length: anchor.length }, (_, index) => right(length - anchor.length + index)));
  let factorization: { split: number; shift: number; knownPrefix: number } | undefined;
  return (text: string, from: number, to: number, matches: RedactionRange[]) => {
    const last = to - length;
    if (from > last) return;
    const first = text.slice(from, last + anchor.length).indexOf(anchor);
    if (first === -1) return;
    let start = from + first;
    if (last - start <= 16) {
      // A bounded number of possible starts needs no factorization.
      for (; start <= last; start++) {
        if (text.startsWith(anchor, start) && text.startsWith(tail, start + length - tail.length)
          && matchesAt(text, start)) appendRedaction(matches, { start, end: start + length });
      }
      return;
    }
    if (!factorization) {
      const ascending = maximalSuffix(length, makeReader, 1);
      const descending = maximalSuffix(length, makeReader, -1);
      const { split, period } = ascending.split >= descending.split ? ascending : descending;
      const shifted = makeReader();
      let common = 0;
      while (common < split && left(common) === shifted(period + common)) common++;
      factorization = common === split
        ? { split, shift: period, knownPrefix: length - period }
        : { split, shift: Math.max(split - 1, length - split) + 1, knownPrefix: 0 };
    }
    const { split, shift, knownPrefix } = factorization;
    let known = 0;
    while (start <= last) {
      let index = Math.max(split, known);
      while (index < length && right(index) === text.charCodeAt(start + index)) index++;
      if (index < length) {
        start += index - split + 1;
        known = 0;
      } else {
        index = split;
        while (index > known && left(index - 1) === text.charCodeAt(start + index - 1)) index--;
        if (index <= known) appendRedaction(matches, { start, end: start + length });
        start += shift;
        known = knownPrefix;
      }
    }
  };
}
