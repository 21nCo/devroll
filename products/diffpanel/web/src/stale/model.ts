/** Basis details returned by the daemon's re-check and Submit endpoints. */
export interface BasisCheck {
  repository?: string;
  ref?: string;
  issue?: string;
  updatedAt?: string;
  status: "current" | "stale" | "not-rechecked";
  reason?: string;
  change?: {
    files: Array<{ path: string; additions: number; deletions: number }>;
    commits: Array<{ commit: string; subject: string }>;
  };
}

export interface ReviewBasisCheck {
  items: Array<{ itemId: string; checks: BasisCheck[] }>;
}

/** Both daemon responses list stale IDs in the request's item order. */
export function matchesStale(shown: string[], checked: string[]): boolean {
  return shown.length === checked.length && shown.every((id, index) => id === checked[index]);
}
