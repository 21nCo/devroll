import type { ScreenshotsEvidence } from "./compare/pair.js";

type ScreenshotKey<Key> = { key: Key; signature: string };
export type ScreenshotGroups<Key> = Map<string, ScreenshotKey<Key>[]>;

/** Signatures use the same UTF-16 order on every machine. */
function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  return Number(left > right);
}

function screenshotSignature(entry: ScreenshotsEvidence): string {
  return JSON.stringify([
    entry.title, entry.caption, [...entry.for.items].sort(compareCodeUnits), entry.mode, entry.threshold,
    entry.shots.map(({ id, label, viewport, theme, state, before, after }) =>
      [id, label, viewport.width, viewport.height, theme, state, before, after]),
  ]);
}

/** Keep repeated block IDs separate, even when blocks are edited or reordered. */
export function matchScreenshots<Key>(
  entries: readonly ScreenshotsEvidence[],
  priorGroups: ScreenshotGroups<Key>,
  newKey: () => Key,
): { keys: Key[]; groups: ScreenshotGroups<Key> } {
  const nextScreenshots: ScreenshotGroups<Key> = new Map();
  const identities = entries.map((entry) => {
    const identity = { key: newKey(), signature: screenshotSignature(entry) };
    const next = nextScreenshots.get(entry.id) ?? [];
    next.push(identity);
    nextScreenshots.set(entry.id, next);
    return identity;
  });
  for (const [id, next] of nextScreenshots) {
    const prior = priorGroups.get(id) ?? [];
    const signatures = (group: ScreenshotKey<Key>[]) => JSON.stringify(group.map(({ signature }) => signature).sort(compareCodeUnits));
    // With the same signatures the group only moved, so matching by signature keeps repeated blocks in order.
    const edited = prior.length === next.length && signatures(prior) !== signatures(next);
    const reserved = new Set<ScreenshotKey<Key>>();
    const unassigned = next.filter((identity, index) => {
      const samePosition = prior[index];
      // An edit can add or remove a repeat of another block's signature. Unchanged blocks get first claim to their keys.
      if (!edited || samePosition?.signature !== identity.signature) return true;
      identity.key = samePosition.key;
      reserved.add(samePosition);
      return false;
    });
    const previous = prior.filter((identity) => !reserved.has(identity));
    const unmatched = unassigned.filter((identity) => {
      const match = previous.findIndex(({ signature }) => signature === identity.signature);
      if (match < 0) return true;
      identity.key = previous.splice(match, 1)[0]!.key;
      return false;
    });
    // A single remaining block on each side is an edit, once unchanged same-ID blocks have been matched.
    if (previous.length === 1 && unmatched.length === 1) unmatched[0]!.key = previous[0]!.key;
  }
  return { keys: identities.map(({ key }) => key), groups: nextScreenshots };
}
