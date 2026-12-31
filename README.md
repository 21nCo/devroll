<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://cdn.21n.org/devroll/social/v1/github/banner-dark.png">
  <img src="https://cdn.21n.org/devroll/social/v1/github/banner-light.png" alt="Devroll: Developer tools for the AI era" width="100%">
</picture>

# Devroll

Devroll is a monorepo of developer tools from 21n that share code. Each tool keeps its own name, packages and docs; code that two or more tools need lives once in `packages/`.

## Devroll CLI

The `devroll` command starts worktree environments, runs browser flows, reviews committed changes, and serves MCP tools.

```sh
npm install --global devroll
devroll --help
devroll list
```

See the [Devroll CLI guide](packages/devroll/README.md) for first-time setup, command examples, MCP, and the pull request Action.

## Tools

| Tool | What it does | Packages | Docs |
| --- | --- | --- | --- |
| Diffpanel | Local-first, agent-generated code review chapters across editor surfaces | `diffpanel`, `@diffpanel/*` | [products/diffpanel](products/diffpanel/README.md) |
| Iterbar | Dev-mode bar for switching design variants, annotating UI and sending feedback with runtime evidence to local coding agents | `iterbar`, `@iterbar/*` | [products/iterbar/bare](products/iterbar/bare/README.md) |

## Layout

```text
packages/
  devroll/            the `devroll` front door and product catalog
  cli/                the CLI dispatcher and MCP commands
  dev/                local development environments
  probe/              browser flows and evidence
  review/             committed-change review and GitHub Action
  <shared>/           shared `@devroll/*` packages used by more than one tool
products/
  diffpanel/          Diffpanel's CLI, VS Code extension, packages and agent skill
  <tool>/             one directory per tool
scripts/              release and package-verification scripts
```

A tool joins this repository when it shares runtime code with a tool already here. General-purpose building blocks that other developers would add to their own apps belong in Superfunctions instead, and Devroll tools depend on them as ordinary packages.

## Development

Devroll uses Node.js 22.13 or newer and pnpm (pinned through `packageManager`).

```bash
nvm use
pnpm install
pnpm validate
```

To run one package's tests from a fresh checkout, let turbo build what they import first, for example `pnpm exec turbo run test --filter=iterbar --filter=@iterbar/cli`; the packages' own `test` scripts only run their tests.

`pnpm validate` lints, typechecks, tests and builds every workspace, then packs the public packages and installs them in a clean external consumer. The **Verify** workflow runs the same command on every pull request and on `main`.

### When GitHub has no macOS runner

This Depot fallback applies only to older workflow runs that put the macOS browser job on the pull request.

GitHub sometimes cancels the **Playwright Chromium (macos-latest)** check because no macOS runner was free, or leaves it queued for a long time. Once it is cancelled for that reason, or has been queued for 15 minutes, a maintainer can run the same tests on Depot CI for an open, up-to-date pull request, and the check reports their result:

```bash
node scripts/macos-depot-fallback.mjs <pull request> --dry-run   # what it would do
node scripts/macos-depot-fallback.mjs <pull request>
```

If GitHub's run is still queued, the script cancels it first. Before each run the script checks that this workflow stays within 600 macOS minutes a month and that the run fits in Depot's included minutes. Those checks are in the script only. Starting or retrying **Iterbar browser tests on Depot CI** from the Depot dashboard or with `depot ci` skips them and can cost money, so always use the script. Runs started another way still count towards the limit afterwards.

## Publishing packages

Public packages are released by pushing a package-specific version tag in the form `<slug>-v<version>`. The **Publish tagged package** workflow resolves the slug through `release-packages.json`, checks that the tag matches the package's exact `package.json` version, builds and tests that package, verifies its tarball in a clean consumer, then hands that tarball to a separate publish job that publishes it through npm trusted publishing (OIDC). Each package's trusted publisher on npm points at `21nCo/devroll` and `publish-tag.yml`. The workflow has no npm token. npm can only attach a trusted publisher to a package that already exists, so before a new package's first tag a maintainer claims the name with a `0.0.0` placeholder. In a new empty directory outside the repository, write a `package.json` containing only the package's `"name"` and `"version": "0.0.0"`, check that `npm pack --dry-run` lists only `package.json`, then run `npm publish --access public` with 2FA. Don't hand-publish the real version, or its tag will fail at `npm publish` because that version already exists. Then add the trusted publisher with **Allow npm publish** enabled and push the release tag within 2 days, because npm expires a trusted publisher configuration that has not completed a successful publish within 2 days of creation. After that release, deprecate the placeholder with `npm deprecate <name>@0.0.0 "Name placeholder; install a released version"`. Prerelease versions (for example `0.1.0-beta.1`) publish under the `next` dist-tag. The placeholder keeps `latest` until the package's first stable release, so make the first release a stable version; after a prerelease-only first release, an unqualified install gets the empty placeholder and users have to install by the prerelease's dist-tag.

Release the seven Devroll CLI packages at the same version from the same commit. Publish in this tag order, waiting for each publication before starting the next.

1. `devroll-dev-v<version>`
2. `devroll-harness-v<version>`
3. `devroll-probe-v<version>`
4. `devroll-review-v<version>`
5. `devroll-tools-v<version>`
6. `devroll-cli-v<version>`
7. `devroll-v<version>`

The Probe release stages macOS helpers for both architectures from that release commit. Diffpanel and Iterbar have separate versions.

Iterbar's nine packages are released together at one version, in this order, each tag after the previous one's run has published: `iterbar-core-v<version>`, `iterbar-cli-v<version>`, `iterbar-variants-v<version>`, `iterbar-controls-v<version>`, `iterbar-bar-v<version>`, `iterbar-vite-v<version>`, `iterbar-react-v<version>`, `iterbar-svelte-v<version>`, then `iterbar-v<version>`. pnpm packs each Iterbar workspace dependency as that exact version, so each run checks that the Iterbar packages its package depends on are already on npm at its version. `iterbar` is the front door: its root export is `@iterbar/core`, pinned to the same version, and its `iterbar` command runs `@iterbar/cli` at the same version. `scripts/release-targets.test.mjs` fails when the nine versions differ or when a package is listed before one it depends on. The framework packages (`@iterbar/variants`, `@iterbar/bar`, `@iterbar/vite`, `@iterbar/react` and `@iterbar/svelte`) had their first version, 0.3.0, published by hand, as [products/iterbar/RELEASE-FIRST-PUBLISH.md](products/iterbar/RELEASE-FIRST-PUBLISH.md) lists; every later release takes the tags above. `@iterbar/controls` joins the release at 0.4.0: before its first tag, a maintainer claims the name with the `0.0.0` placeholder and adds its trusted publisher, as described above.

To add a package to the release flow, add it to `release-packages.json` and add its `<slug>-v*.*.*` trigger to `.github/workflows/publish-tag.yml`; `scripts/release-targets.test.mjs` fails when the two drift apart. A failed run can be retried from the workflow's manual dispatch with the existing tag, run on that tag (`gh workflow run publish-tag.yml --ref <tag> -f release_tag=<tag>`) so npm provenance records the published commit.
