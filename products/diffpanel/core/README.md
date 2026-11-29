# diffpanel

Diffpanel turns repository changes and snapshots into persistent, agent-generated review chapters. A coding agent
(Codex, Claude or Cursor Agent) reads an immutable snapshot of a change and writes a review that walks through it in
chapters, covering every changed item exactly once; editor surfaces such as the VS Code and Cursor extension then
browse the chapters and open each change in a native diff editor (or, for a repository snapshot, the saved file). Diffpanel is part of
[Devroll](https://github.com/21nCo/devroll), 21n's developer tools, and is in preview.

`diffpanel` is the core: the browser-safe review schemas, the exact-coverage validation that every generated review
must pass, and title helpers, plus Node-only hashing helpers under `diffpanel/node`. The other Diffpanel packages
and surfaces build on it.

## Install

```bash
npm install diffpanel
```

Requires Node.js 22.13 or newer for the Node entry point. The root export is safe to bundle for browsers.

## Validate a generated review

A review run has a manifest (the scope and every file and item in the snapshot) and the generated review (its
prologue and chapters). `validateGeneratedReview` checks both against the schemas and then the review's rules:

- **Coverage:** each manifest item ID occurs exactly once across all chapters' `itemRefs` (a repeat, even within one
  chapter, fails), and no other IDs appear.
- **Diagram evidence:** `diagramItemRefs` don't count toward coverage. The prologue's diagram may cite any manifest
  item; a chapter's diagram may cite only items of that chapter or the chapters under it.
- **Diagram assessment:** when the manifest sets `requirements.diagramAssessment` (Diffpanel sets it for newly
  prepared runs) or the review includes one, the review must carry a `diagramAssessment` and either include the
  overview diagram or give `overviewOmissionReason` (and, for an `architectural` review, chapter diagrams or
  `chapterDiagramOmissionReason`). In that case an overview diagram must also cite its evidence in the prologue's
  `diagramItemRefs`, and a chapter diagram always must, in the chapter's. The full rules are in Diffpanel's
  [output schema reference](https://github.com/21nCo/devroll/blob/main/products/diffpanel/skills/diffpanel-chapters/references/output-schema.md).

```ts
import { validateGeneratedReview } from "diffpanel";

const result = validateGeneratedReview(manifest, review);
if (!result.valid) {
  console.error(result.errors);
  console.error({
    missing: result.missingItemRefs,
    duplicated: result.duplicateItemRefs,
    unknown: result.extraItemRefs,
  });
}
```

`assertGeneratedReview(manifest, review)` throws on the same problems and returns the parsed review.

## Schemas

The Zod schemas describe the review data that Diffpanel's generators, storage and surfaces exchange:

| Schema | Describes |
| --- | --- |
| `reviewScopeSchema` | What was captured: the worktree, staged changes, a ref range, or a whole repository at a ref |
| `reviewManifestSchema` | A run's snapshot: scope, files, items and skipped entries |
| `generatedReviewSchema` | An agent's review: optional title and diagram assessment, a prologue and at least one chapter |
| `chapterSchema`, `prologueSchema`, `focusAreaSchema`, `keyChangeSchema` | The parts of a review |
| `reviewTitleSchema` | A review title, 1 to 80 characters |

The types `ReviewScope`, `ReviewItem`, `ReviewFile`, `ReviewManifest`, `GeneratedReview`, `Chapter` and `Prologue`
are exported too; infer any other with Zod, for example `z.infer<typeof focusAreaSchema>`.

```ts
import { reviewManifestSchema, generatedReviewSchema, type GeneratedReview } from "diffpanel";

const manifest = reviewManifestSchema.parse(JSON.parse(manifestJson));
const review: GeneratedReview = generatedReviewSchema.parse(JSON.parse(reviewJson));
```

## Titles

```ts
import { displayReviewTitle, parseReviewTitle, titleForScope } from "diffpanel";

const scope = { type: "staged", baseRef: "HEAD", baseSha: "0000000" } as const;

parseReviewTitle("  PR 568 DataFn foundations "); // "PR 568 DataFn foundations", or throws when empty or too long
titleForScope(scope); // "Staged changes"
displayReviewTitle(undefined, scope); // the custom title when set, else the scope's label
```

## Node helpers

```ts
import { createRunId, sha256, stableId } from "diffpanel/node";

const runId = createRunId(); // a new run identifier
const digest = sha256("file contents");
const itemId = stableId("item", "src/app.ts", 12);
```

## Using Diffpanel

Reviews are made and browsed with Diffpanel's command line, its `diffpanel-chapters` agent skill and its VS Code and
Cursor extension, which are not on npm yet. To use them today, build them from the
[Devroll repository](https://github.com/21nCo/devroll/tree/main/products/diffpanel) as its README describes.

## Packages

`diffpanel` is the core and, for now, the only Diffpanel package on npm. The scoped packages below are the rest of
Diffpanel; they are built in the [Devroll repository](https://github.com/21nCo/devroll/tree/main/products/diffpanel)
and are not published yet.

| Package | What it is |
| --- | --- |
| `diffpanel` | Review schemas, exact-coverage validation and title helpers; Node hashing helpers under `diffpanel/node` |
| `@diffpanel/generation` | Provider-neutral generation instructions, generation-input formatting and output validation |
| `@diffpanel/git` | Bounded, cancellation-aware Git capture of worktree, staged, range and repository snapshots |
| `@diffpanel/presentation` | Framework-neutral chapter navigation, change grouping and Mermaid diagram policy |
| `@diffpanel/storage` | SQLite metadata and content-addressed storage for review runs |

## License

MIT
