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
