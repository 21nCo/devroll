import { isDecisionItem, type ReviewRequest } from "diffpanel";
import { checkGitBases, type FolderLookup, type ItemBasisCheck } from "./git-basis.js";
import { checkLinearBases, type LinearOptions } from "./linear-basis.js";

/** Re-checks every git and Linear basis, and joins each item's results. */
export async function checkBases(
  request: ReviewRequest, folderOf: FolderLookup, linear: LinearOptions, signal?: AbortSignal,
): Promise<ItemBasisCheck[]> {
  const [git, linked] = await Promise.all([checkGitBases(request, folderOf, signal), checkLinearBases(request, linear, signal)]);
  const byItem = new Map<string, ItemBasisCheck[]>();
  for (const entry of [...git, ...linked]) byItem.set(entry.itemId, [...(byItem.get(entry.itemId) ?? []), entry]);
  return request.items.filter(isDecisionItem).flatMap((item) => {
    const parts = byItem.get(item.id);
    if (!parts) return [];
    const checks = parts.flatMap((part) => part.checks);
    const status = checks.some((entry) => entry.status === "stale") ? "stale"
      : checks.some((entry) => entry.status === "not-rechecked") ? "not-rechecked" : "current";
    return [{ itemId: item.id, status, covered: checks.length === item.basis.length, checks }];
  });
}
