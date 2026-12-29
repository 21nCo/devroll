# Diffpanel

Diffpanel turns repository changes and snapshots into persistent, agent-generated review chapters. Diffpanel lives in the [Devroll](../../README.md) monorepo under `products/diffpanel`. It keeps the review contract independent from its surfaces so the VS Code/Cursor extension, future web app, and future desktop app can consume the same runs.

## Packages

- `cli` publishes `@diffpanel/cli`, which prepares immutable review runs and publishes validated agent output. `npx diffpanel` runs it.
- `vscode` lists generated reviews and opens their items in native diff editors.
- `web` is the private `@diffpanel/web` review app (Svelte 5 and Vite) that `diffpanel serve` serves. The CLI build copies its `dist/` into the CLI package as `dist/web`.
- `core` publishes `diffpanel`, the front door: its `diffpanel` command runs `@diffpanel/cli` at the same version, and its root export is the browser-safe schemas and coverage rules, plus Node-only helpers under `diffpanel/node`.
- `generation` publishes provider-neutral generation instructions and immutable-input formatting.
- `git` captures worktree, staged, ref-range, and repository snapshots.
- `presentation` provides framework-neutral chapter navigation, change grouping, and diagram policy.
- `storage` persists runs in the local Diffpanel library.
- `skills/diffpanel-chapters` lets Codex, Claude, or Cursor Agent generate chapters.
- `skills/diffpanel-review` tells an agent how to run a decision review over the MCP tools: publish, post the link, act on decisions, and report the summary.

## Development

Run these commands from the repository root. Diffpanel uses Node.js 22.13 or newer. If you switch Node major versions after
installing dependencies, reinstall or rebuild `better-sqlite3` before running
the CLI because its native binding is tied to the active Node ABI:

```bash
pnpm --filter @diffpanel/storage rebuild better-sqlite3
```

```bash
nvm use
pnpm install
pnpm validate
pnpm diffpanel doctor
```

Building from source needs Node.js 22 (`.nvmrc`): `@uifn/components-svelte`, which the review app is built with, supports
Node.js 20 to 22, so an install that checks engines strictly refuses a newer one. The published packages already contain
the built app and run on newer versions too.

### Local installation

Build and link the CLI so agent skills and the extension share the same local review library:

```bash
pnpm build
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/products/diffpanel/cli/dist/index.js" "$HOME/.local/bin/diffpanel"
diffpanel doctor
```

Install the skill by symlinking `products/diffpanel/skills/diffpanel-chapters` into the chosen agent's skill directory. For Codex:

```bash
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
ln -s "$PWD/products/diffpanel/skills/diffpanel-chapters" "${CODEX_HOME:-$HOME/.codex}/skills/diffpanel-chapters"
```

Build and install the Cursor/VS Code surface:

```bash
pnpm --filter diffpanel-vscode package
cursor --install-extension products/diffpanel/vscode/diffpanel-0.1.0.vsix
```

During extension development, press `F5` from the monorepo root. The development extension automatically discovers `products/diffpanel/cli/dist/index.js`; packaged installations use `diffpanel` from `PATH` unless `diffpanel.cliPath` is configured.

The default data directory is `~/Library/Application Support/Diffpanel` on macOS. Set `DIFFPANEL_HOME` to use an isolated location. Existing installations automatically continue using the former data directory when it is the only store present.

Archive completed reviews without deleting their immutable snapshots:

```bash
diffpanel archive <run-id>
diffpanel list --include-archived
diffpanel unarchive <run-id>
```

Give a review a readable panel name instead of the git-range label:

```bash
diffpanel prep main...feature --title "PR 568 DataFn foundations"
diffpanel publish review.json --run <run-id> --title "PR 568 DataFn foundations"
diffpanel title <run-id> "PR 568 DataFn foundations"
diffpanel title <run-id> --clear
```

### Generate a review

Invoke `$diffpanel-chapters` from a supported coding agent. The skill prepares an immutable run, generates exact-coverage chapters, validates the JSON, and publishes it. Return to the Diffpanel activity-bar panel to browse the generated review and open its saved files in native diff editors.

## Publishing packages

Diffpanel packages are released with the repository's tag workflow (see [Publishing packages](../../README.md#publishing-packages)). Their tag prefixes are `diffpanel`, `diffpanel-generation`, `diffpanel-git`, `diffpanel-presentation`, `diffpanel-storage`, and `diffpanel-cli`. Publish `diffpanel` first, then generation, git, and presentation, then storage because it depends on the core, generation, and Git packages; publish the CLI last.

`diffpanel` and `@diffpanel/cli` release together at one version: the `diffpanel` command runs `@diffpanel/cli` at exactly its own version, and pnpm packs the CLI's `diffpanel` dependency as that exact version. Tag `diffpanel-v<version>` first, then `diffpanel-cli-v<version>` once the first run has published; the CLI's run checks that `diffpanel` is on npm at its version. Until the CLI is published, `npx diffpanel` at the new version cannot fetch it. `scripts/release-targets.test.mjs` fails when the two versions differ.

The first split release starts with `diffpanel-v0.0.2`: the already-published
`diffpanel@0.0.1` bundled Node crypto and did not expose the browser/Node entry
point boundary required by the reusable packages.
