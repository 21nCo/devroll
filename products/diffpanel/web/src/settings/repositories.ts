import type { ReportBlock, ReviewRequest } from "diffpanel";
import { repositoryName } from "../open-in/model";

/** Repositories cited by the visible review can be set before the host first discovers their checkouts. */
export function citedRepositories(request: ReviewRequest | undefined): string[] {
  const names = new Set<string>();
  const add = (reference: string | undefined) => {
    const name = repositoryName(reference);
    if (name) names.add(name);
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
