import type { ReportBlock, ReviewRequest } from "diffpanel";

/** Repositories cited by the visible review can be set before the host first discovers their checkouts. */
export function citedRepositories(request: ReviewRequest | undefined): string[] {
  const names = new Set<string>();
  const add = (name: string | undefined) => {
    if (name && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name) &&
        !name.split("/").some((part) => part === "." || part === "..")) names.add(name);
  };
  function blocks(entries: readonly ReportBlock[]) {
    for (const block of entries) {
      if (block.type === "section" || block.type === "columns") blocks(block.blocks);
      else if (block.type === "code" || block.type === "diff") add(block.repo);
    }
  }

  for (const item of request?.items ?? []) {
    if (item.type === "report") blocks(item.report.blocks);
    else {
      for (const basis of item.basis) if (basis.kind === "git") add(basis.repo);
      for (const block of item.evidence ?? []) {
        if (block.type === "code" || block.type === "diff") add(block.repo);
      }
    }
  }
  return [...names];
}
