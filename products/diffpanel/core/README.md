# diffpanel

Diffpanel turns repository changes and snapshots into persistent, agent-generated review chapters. A coding agent
(Codex, Claude or Cursor Agent) reads an immutable snapshot of a change and writes a review that walks through it in
chapters, covering every changed item exactly once; editor surfaces such as the VS Code and Cursor extension then
browse the chapters and open each change in a native diff editor (or, for a repository snapshot, the saved file). Diffpanel is part of
[Devroll](https://github.com/21nCo/devroll), 21n's developer tools, and is in preview.

`npx diffpanel` runs Diffpanel's command line, and `import ... from "diffpanel"` gives the core: the browser-safe
review schemas, the exact-coverage validation that every generated review must pass, and title helpers, plus Node-only
hashing helpers under `diffpanel/node`. The other Diffpanel packages and surfaces build on the core.

## Run the command line

```bash
npx diffpanel --help
npx diffpanel doctor
```

The `diffpanel` command runs [`@diffpanel/cli`](https://www.npmjs.com/package/@diffpanel/cli) at exactly this
package's version. It uses the copy installed next to this package, and otherwise has npm fetch that version once, on
first run, into `~/.local/share/devroll/cli` (`%LOCALAPPDATA%\devroll\cli` on Windows). npm then runs the install script
of `better-sqlite3`, the review store's native module, and of no other package. It does so even when your npm settings
switch install scripts off. When `npx` or another npm command starts `diffpanel`, npm passes the project's settings on as
lower-case `npm_config_*` variables, so those do not count: set a registry of your own in `~/.npmrc` or, except on
Windows, as `NPM_CONFIG_REGISTRY`.

`npm install diffpanel` installs only the core and its one dependency, `zod`: none of the command line's packages.
Requires Node.js 22.13 or newer.

A review run starts with a snapshot, which a coding agent then reviews in chapters:

```bash
# Capture a snapshot of a branch's changes (or --worktree, --staged, or --repo [ref] for a whole repository).
npx diffpanel prep main...feature --title "PR 568 DataFn foundations"

# Check the agent's chapters against the snapshot, then save them to the local review library.
npx diffpanel validate review.json --run <run-id>
npx diffpanel publish review.json --run <run-id>

# Browse and maintain the library.
npx diffpanel list
npx diffpanel show <run-id>
npx diffpanel title <run-id> "A clearer name"
npx diffpanel archive <run-id>
npx diffpanel prune --older-than-days 90
npx diffpanel doctor --verify
```

| Command | What it does |
| --- | --- |
| `prep [range]` | Capture an immutable review snapshot and print its receipt path (`--json` for the full receipt) |
| `validate <review-file> --run <run-id>` | Validate generated chapters without publishing them |
| `publish <review-file> --run <run-id>` | Validate and persist generated chapters for a prepared run |
| `list` | List generated and prepared review runs (`--repository`, `--include-archived`, `--json`) |
| `show <run-id>` | Read a complete review run as JSON |
| `title <run-id> [title]` | Set a review's display name, or `--clear` it back to the Git scope's label |
| `archive <run-id>`, `unarchive <run-id>` | Hide a review from default listings, or restore it |
| `content <run-id> <file-id> <before\|after>` | Read immutable file content for an editor diff |
| `prune` | Delete expired runs and collect unreferenced blobs |
| `serve` | Run the local review daemon and the review web app, and print its address, normally `https://diffpanel.localhost` (`--port`, default 7377 or `DIFFPANEL_PORT`; `--stop` stops it) |
| `open [link]` | Open the review app, or the page of a posted link, in your browser (`--print` prints the path of the private file that opens it) |
| `export <review-id>` | Write a review as an HTML file, or a ZIP file when its images are over 25 MB, with its JSON source, and print both paths (`--report <item-id>` for one report, `--out <dir>`, `--json` for the paths and the number of screenshots) |
| `doctor` | Print the installation and storage configuration; `--verify` checks saved runs; `--linear` reads one issue with `DIFFPANEL_LINEAR_API_KEY` to show whether the key works (it never prints the key) |

Run `npx diffpanel <command> --help` for every option, and `npx diffpanel --version` for the version.

## Review app

```bash
npx diffpanel serve
```

`serve` runs a local daemon and a web app, prints the app's address and, in a terminal, opens it in your browser. The
address is `https://diffpanel.localhost`. The first `serve` in a terminal lists the setup this needs on your computer
and asks once before doing it. Diffpanel uses the local proxy from Devroll (formerly DevFn). When `serve` uses
Devroll's shared proxy, it prints `https://diffpanel.localhost` if port 443 reaches that proxy, or the address with
the proxy's own HTTPS port otherwise, even if you decline the setup.
The address is `https://diffpanel.localhost:8443` when `serve` uses Diffpanel's fallback proxy and port 443 does not
reach it. Without a usable Caddy binary (on `PATH`, or downloaded by an earlier Devroll setup), or when the local proxy
cannot serve the name, `serve` uses `http://127.0.0.1:<port>` (port 7377 unless you set `--port` or `DIFFPANEL_PORT`)
and says why. Coding agents send reviews to it over MCP: add `npx -y diffpanel mcp` to your
agent as a stdio MCP server. It starts `diffpanel serve` when no daemon answers, and offers `publish_review`,
`list_reviews`, `get_decisions`, `wait_for_decisions`, `mark_working`, `mark_applied`, `reply`, `add_assets` and
`backup_status` (which records where a backup of an export stands). `publish_review` takes only the `diffpanel` field of
a Devroll review result as `devrollVerdict` and adds it as a report when at least one decision cites the same Git
repository and every decision citing that repository uses the verdict's full commit.

Run `npx devroll dev setup` to do the setup later.

The printed address and posted links only send you on to the app, whose own port is new each time `serve` starts. The
first link you open after a start shows a page with a button that opens the app in your default browser.
`npx diffpanel open` does the same from a terminal.

After upgrading, run `npx diffpanel serve --stop` and start `serve` again, so the running daemon is the new version.

In the app you read reports, make decisions and submit them. Accept the rest and Submit act only on what you
confirmed: if the plan or a decision changed in the meantime, they are refused and nothing is written.

- **Archive:** archive or restore a whole review from its header; a run of a series can archive the whole series.
  Archived reviews move to the Archive page and stay readable. By default a review is archived 30 days after it is done:
  submitted, if it asks for decisions, and every report in it read (a review with no items stays). Restoring it starts
  the 30 days again. Settings changes that to 14 or 90 days, or turns it off with Never.
- **Appearance:** System, Light or Dark, from the foot of the sidebar or from Settings. Exported files carry both
  colour schemes.
- **Screenshots:** `npx diffpanel assets add <file...>`, or the `add_assets` tool, stores PNG, JPEG or WebP images in
  the library. A review that names an image the library does not hold is refused with `asset_missing`.

### On a computer that several people use

This matters only on a computer that several people use with their own accounts.

- The page opens only from your own account on this computer, and each start has a new key.
- After Diffpanel has stopped, another program on the same computer may take its address. Start Diffpanel again before
  you open the page. You then see the review app, or a page with the button "Open Diffpanel" or "Open this review"; a
  page that looks different is not ours. Such a program gets no working key and no saved review.
- Something you send in the very moment of a stop may not arrive at Diffpanel. Send it again after the start.
- A page that is already open stays visible after a stop, with a warning. Close the tab when others use the computer too.
- Old keys stay in the browser's storage and open nothing any more. Clearing the site's data for `127.0.0.1` removes
  them.

### Configuration

The review library lives in `~/Library/Application Support/Diffpanel` on macOS. Set `DIFFPANEL_HOME` to use another
folder, for example an isolated one per project or for tests; `serve` then uses `http://127.0.0.1:<port>`.
`CONDUCTOR_HOME` also moves the library, like `DIFFPANEL_HOME`, which wins when both are set, and a library in another
folder uses `http://127.0.0.1:<port>`.

## Install the library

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
- **Screenshots:** a chapter may carry `visuals`, blocks of before/after screenshots (`type: "screenshots"`) that cite
  library images by `sha256:<64 lowercase hex>` ref only, at most 12 shots per block and 40 refs per review. Each shot
  has a `before` or an `after` image (the other may be `null`), shot ids are unique in a block, and `for.items` may name
  only the chapter's own `itemRefs`. A chapter without them may say why in `visualsOmissionReason`; the two exclude each
  other. A decision item cites the same block in `evidence`.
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

Reviews are written by Diffpanel's `diffpanel-chapters` agent skill, which runs the command line above to prepare a
snapshot, generate exact-coverage chapters and publish them, and browsed in Diffpanel's VS Code and Cursor extension.
The skill and the extension are not on npm yet; to use them today, install them from the
[Devroll repository](https://github.com/21nCo/devroll/tree/main/products/diffpanel) as its README describes.

## Packages

`diffpanel` is the front door: the `diffpanel` command and the core. The scoped packages below are the rest of
Diffpanel, for direct use:

| Package | What it is |
| --- | --- |
| `@diffpanel/cli` | The command line that `npx diffpanel` runs |
| `@diffpanel/git` | Bounded, cancellation-aware Git capture of worktree, staged, range and repository snapshots |
| `@diffpanel/storage` | SQLite metadata and content-addressed storage for review runs |
| `@diffpanel/generation` | Provider-neutral generation instructions, generation-input formatting and output validation |
| `@diffpanel/presentation` | Framework-neutral chapter navigation, change grouping and Mermaid diagram policy (not on npm yet) |

## License

MIT
