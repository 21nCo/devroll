# First publish of the Iterbar framework packages

This is the runbook of the 0.3.0 first publish, kept for reference: those five packages are on npm now. A later
release follows [Every later release](#every-later-release-oidc-only). `@iterbar/controls`, first released at 0.4.0,
takes the repository's placeholder route instead (the root README, Publishing packages).

`@iterbar/variants`, `@iterbar/bar`, `@iterbar/vite`, `@iterbar/react` and `@iterbar/svelte` aren't on npm yet. The
repository is ready to release them: each one is in `release-packages.json` and `publish-tag.yml`, at the version
`iterbar`, `@iterbar/core` and `@iterbar/cli` share. But npm can only attach a trusted publisher to a package that
already exists, so the first version of each one is published by hand, by the owner, with 2FA. Every later release
goes through the tag workflow and npm trusted publishing (OIDC), like the rest of the repository.

These are the commands for that first release. Nothing in this repository runs them.

- No `0.0.0` placeholders: the first version published by hand is the real release.
- Never create or use an npm token. The hand publish uses your own npm login and its 2FA prompt; after it, publishing
  goes only through the workflow's OIDC identity.

## Before you start

The release waits until all three of these have landed on `main`:

1. the docked toolbar (`roll-25-iterbar-docked-toolbar`), signed off and merged;
2. ROLL-15 (the credential-leak fix: evidence off);
3. ROLL-55 (catchfn 0.2.0).

ROLL-15's first PR (#28) added the console and network evidence capture, on by default; the gate is the fix that
turns it off. On `main`, check that a bar mounted by the Vite plugin with its default options captures no evidence
before you go on. Also check that `products/iterbar/bar/THIRD-PARTY-NOTICES.md` carries the license notice of every
package `dist/` bundles at that point, catchfn's (at the version ROLL-55 brings in) included.

Then:

1. **Pick the version.** All eight Iterbar packages release at one version, `V` below (for example `0.3.0`). Make it
   a stable version, not a prerelease: a prerelease publishes under the `next` dist-tag, which leaves the new packages
   without a `latest`.
2. **Bump and merge.** In one reviewed PR, set `"version"` to `V` in all eight `package.json` files
   (`products/iterbar/{core,cli,variants,bar,vite,react,svelte,bare}`), and update the `iterbar` README
   ([below](#the-iterbar-readme-in-the-same-release)). `scripts/release-targets.test.mjs` fails if any of the eight
   differ. Merge it and wait for **Verify** and the Playwright jobs to pass on `main`.
3. **Check your npm login:**

   ```bash
   npm whoami
   npm owner ls @iterbar/core   # your account must be listed: the new packages go into the same @iterbar scope
   ```

4. **Check that none of the five exists yet** (each prints an `E404`):

   ```bash
   for name in @iterbar/variants @iterbar/bar @iterbar/vite @iterbar/react @iterbar/svelte; do npm view "$name" version; done
   ```

## Release order

Each package must be on npm before the ones that depend on it, because pnpm packs each workspace dependency as the
exact version `V`:

1. `@iterbar/core`: tag, through the workflow (OIDC)
2. `@iterbar/cli`: tag, through the workflow (OIDC)
3. `@iterbar/variants`: first version by hand
4. `@iterbar/bar`: first version by hand (depends on variants and core)
5. `@iterbar/vite`: first version by hand (depends on bar, cli and core)
6. `@iterbar/react`: first version by hand (depends on variants)
7. `@iterbar/svelte`: first version by hand (depends on variants)
8. `iterbar`: tag, through the workflow (OIDC), carrying the updated README

## 1. Release core and cli through the workflow

On the merged version-bump commit on `main`, as for every Iterbar release so far. Every tag in this release, including
`iterbar`'s in step 5, goes on that one commit.

Each block below is one command chained with `&&` (this holds for the rest of this list too): it stops at the first
failure and prints its `OK` line only when every step passed. Run the blocks one at a time, and don't run the next until
the previous one printed its `OK`. A run that fails can be retried from the workflow's manual dispatch on its tag.

Pick the commit, with `V` set to the version you chose:

```bash
git switch main && git pull --ff-only \
  && V=0.3.0 \
  && RELEASE_SHA="$(git rev-parse HEAD)" \
  && git log -1 --oneline "$RELEASE_SHA" \
  && echo "OK release commit $RELEASE_SHA: check that it is the version-bump merge before going on"
```

Release `@iterbar/core`:

```bash
git tag "iterbar-core-v$V" "$RELEASE_SHA" && git push origin "iterbar-core-v$V" \
  && sleep 15 \
  && run_id="$(gh run list --workflow publish-tag.yml --branch "iterbar-core-v$V" --limit 1 --json databaseId --jq '.[0].databaseId')" \
  && test -n "$run_id" \
  && gh run watch --exit-status "$run_id" \
  && test "$(npm view "@iterbar/core@$V" version)" = "$V" \
  && echo "OK @iterbar/core $V"
```

Then `@iterbar/cli`:

```bash
git tag "iterbar-cli-v$V" "$RELEASE_SHA" && git push origin "iterbar-cli-v$V" \
  && sleep 15 \
  && run_id="$(gh run list --workflow publish-tag.yml --branch "iterbar-cli-v$V" --limit 1 --json databaseId --jq '.[0].databaseId')" \
  && test -n "$run_id" \
  && gh run watch --exit-status "$run_id" \
  && test "$(npm view "@iterbar/cli@$V" version)" = "$V" \
  && echo "OK @iterbar/cli $V"
```

## 2. Build, test and pack the five, from a clean checkout of that commit

Pack from a fresh clone, so nothing local leaks into the tarballs. Each block below is one command chained with `&&`:
it stops at the first failure and prints its `OK` line only when every step passed. Run the blocks one at a time, and
don't run the next until the previous one printed its `OK`.

Set up the clone, from your usual checkout (in a new shell, set `V` again first):

```bash
test -n "$V" \
  && RELEASE_SHA="$(git rev-parse --verify "iterbar-cli-v$V^{commit}")" \
  && git clone https://github.com/21nCo/devroll.git ~/iterbar-first-publish/devroll \
  && cd ~/iterbar-first-publish/devroll \
  && git checkout --detach "$RELEASE_SHA" \
  && test "$(git rev-parse HEAD)" = "$RELEASE_SHA" \
  && checkout_status="$(git status --porcelain)" && test -z "$checkout_status" \
  && PACKS="$HOME/iterbar-first-publish/packs" && mkdir -p "$PACKS" \
  && echo "OK clean checkout at $RELEASE_SHA"
```

Install with the pnpm version the repository pins. If `pnpm --version` doesn't print `11.16.0` (through Corepack or
not), run `npm install --global pnpm@11.16.0` first:

```bash
test "$(pnpm --version)" = "11.16.0" \
  && pnpm install --frozen-lockfile --ignore-scripts \
  && pnpm rebuild esbuild \
  && pnpm lint \
  && echo "OK installed"
```

Then, for each package in order: build it with the workspace packages it depends on, run its tests, pack it with pnpm
(which writes `V` in place of each `workspace:*`), check that the whole tarball reads back, and check that its manifest has version `V`
and no `workspace:` reference left (one packed with npm instead of pnpm would keep them: don't publish it).

```bash
pnpm --filter "{./products/iterbar/variants}..." build \
  && pnpm --filter ./products/iterbar/variants test \
  && (cd products/iterbar/variants && pnpm pack --pack-destination "$PACKS") \
  && tar -tzf "$PACKS/iterbar-variants-$V.tgz" > /dev/null \
  && tar -xzOf "$PACKS/iterbar-variants-$V.tgz" package/package.json | node -e 'const m = JSON.parse(require("fs").readFileSync(0, "utf8")); if (m.version !== process.argv[1] || JSON.stringify(m).includes("workspace:")) process.exit(1)' "$V" \
  && echo "OK packed @iterbar/variants"
```

```bash
pnpm --filter "{./products/iterbar/bar}..." build \
  && pnpm --filter ./products/iterbar/bar test \
  && (cd products/iterbar/bar && pnpm pack --pack-destination "$PACKS") \
  && tar -tzf "$PACKS/iterbar-bar-$V.tgz" > /dev/null \
  && tar -xzOf "$PACKS/iterbar-bar-$V.tgz" package/package.json | node -e 'const m = JSON.parse(require("fs").readFileSync(0, "utf8")); if (m.version !== process.argv[1] || JSON.stringify(m).includes("workspace:")) process.exit(1)' "$V" \
  && echo "OK packed @iterbar/bar"
```

```bash
pnpm --filter "{./products/iterbar/vite}..." build \
  && pnpm --filter ./products/iterbar/vite test \
  && (cd products/iterbar/vite && pnpm pack --pack-destination "$PACKS") \
  && tar -tzf "$PACKS/iterbar-vite-$V.tgz" > /dev/null \
  && tar -xzOf "$PACKS/iterbar-vite-$V.tgz" package/package.json | node -e 'const m = JSON.parse(require("fs").readFileSync(0, "utf8")); if (m.version !== process.argv[1] || JSON.stringify(m).includes("workspace:")) process.exit(1)' "$V" \
  && echo "OK packed @iterbar/vite"
```

```bash
pnpm --filter "{./products/iterbar/react}..." build \
  && pnpm --filter ./products/iterbar/react test \
  && (cd products/iterbar/react && pnpm pack --pack-destination "$PACKS") \
  && tar -tzf "$PACKS/iterbar-react-$V.tgz" > /dev/null \
  && tar -xzOf "$PACKS/iterbar-react-$V.tgz" package/package.json | node -e 'const m = JSON.parse(require("fs").readFileSync(0, "utf8")); if (m.version !== process.argv[1] || JSON.stringify(m).includes("workspace:")) process.exit(1)' "$V" \
  && echo "OK packed @iterbar/react"
```

```bash
pnpm --filter "{./products/iterbar/svelte}..." build \
  && pnpm --filter ./products/iterbar/svelte test \
  && (cd products/iterbar/svelte && pnpm pack --pack-destination "$PACKS") \
  && tar -tzf "$PACKS/iterbar-svelte-$V.tgz" > /dev/null \
  && tar -xzOf "$PACKS/iterbar-svelte-$V.tgz" package/package.json | node -e 'const m = JSON.parse(require("fs").readFileSync(0, "utf8")); if (m.version !== process.argv[1] || JSON.stringify(m).includes("workspace:")) process.exit(1)' "$V" \
  && echo "OK packed @iterbar/svelte"
```

## 3. Publish each one by hand, in order

`npm publish` asks for your one-time password (or opens the browser for a security key) on each run. Publish the
tarball you checked, not the folder, with `--tag latest` so your npm configuration can't pick another dist-tag. Run one line at a time: each publishes one package, then checks that npm has it
at exactly `V`, and prints `OK` only then. Don't run the next line until the previous one printed its `OK`; if a
publish fails, fix the cause and run the same line again:

```bash
npm publish "$PACKS/iterbar-variants-$V.tgz" --access public --tag latest && test "$(npm view "@iterbar/variants@$V" version)" = "$V" && echo "OK @iterbar/variants"
npm publish "$PACKS/iterbar-bar-$V.tgz" --access public --tag latest && test "$(npm view "@iterbar/bar@$V" version)" = "$V" && echo "OK @iterbar/bar"
npm publish "$PACKS/iterbar-vite-$V.tgz" --access public --tag latest && test "$(npm view "@iterbar/vite@$V" version)" = "$V" && echo "OK @iterbar/vite"
npm publish "$PACKS/iterbar-react-$V.tgz" --access public --tag latest && test "$(npm view "@iterbar/react@$V" version)" = "$V" && echo "OK @iterbar/react"
npm publish "$PACKS/iterbar-svelte-$V.tgz" --access public --tag latest && test "$(npm view "@iterbar/svelte@$V" version)" = "$V" && echo "OK @iterbar/svelte"
```

The registry can take a moment to show a new version: if a `test` fails right after a successful publish, rerun only
`npm view "<name>@$V" version` until it prints `V`, rather than publishing again. Then check each one's dependencies:

```bash
for name in @iterbar/variants @iterbar/bar @iterbar/vite @iterbar/react @iterbar/svelte; do npm view "$name@$V" dependencies; done
# variants: @iterbar/core at V; bar: @iterbar/variants and @iterbar/core at V;
# vite: @iterbar/bar, @iterbar/cli and @iterbar/core at V (and magic-string); react and svelte: @iterbar/variants at V
```

Then check that each has `latest` at `V`, and that they install together from the registry:

```bash
for name in @iterbar/variants @iterbar/bar @iterbar/vite @iterbar/react @iterbar/svelte; do npm view "$name" dist-tags; done
CHECK="$(mktemp -d)" \
  && (cd "$CHECK" \
    && npm init --yes >/dev/null \
    && npm install --no-audit --no-fund "@iterbar/vite@$V" "@iterbar/react@$V" "@iterbar/svelte@$V" \
    && node --input-type=module --eval 'const { iterbar } = await import("@iterbar/vite"); const { Variants } = await import("@iterbar/react"); if (iterbar().name !== "iterbar" || typeof Variants !== "function") throw new Error("broken install")' \
    && node ~/iterbar-first-publish/devroll/scripts/verify-svelte-entry.mjs "$CHECK"); smoke_status=$?; rm -rf "$CHECK"; test "$smoke_status" -eq 0 && echo "OK installed from npm"
```

Don't push `iterbar-variants-v$V`, `iterbar-bar-v$V`, `iterbar-vite-v$V`, `iterbar-react-v$V` or `iterbar-svelte-v$V`
for this first version: the workflow would try to publish a version that's already on npm, and fail.

## 4. Add a trusted publisher to each of the five

On [npmjs.com](https://www.npmjs.com), for each of `@iterbar/variants`, `@iterbar/bar`, `@iterbar/vite`,
`@iterbar/react` and `@iterbar/svelte`: open the package, then **Settings**, then **Trusted Publisher**, choose
**GitHub Actions** and fill in:

| Field | Value |
| --- | --- |
| Organization or user | `21nCo` |
| Repository | `devroll` |
| Workflow filename | `publish-tag.yml` |
| Environment name | leave empty: the workflow's publish job uses no GitHub environment |
| Allow npm publish | enabled: the workflow runs `npm publish`, so a publisher limited to staging is refused |

These are the same values as the trusted publishers of `iterbar`, `@iterbar/core` and `@iterbar/cli`. Compare each
new one with `@iterbar/core`'s settings page, including its publishing access setting.

The repository README notes that npm expires a trusted publisher that hasn't completed a publish within 2 days of
being added. Before the next release's tags, open each of the five packages' **Trusted Publisher** settings: if one is
gone or marked expired, delete it if it's still listed and add it again with the values above.

## 5. Release iterbar through the workflow

Back in your usual checkout. Tag the release commit itself, not whatever is checked out now (`main` may have moved
on since step 1):

```bash
git tag "iterbar-v$V" "iterbar-cli-v$V^{commit}" && git push origin "iterbar-v$V" \
  && sleep 15 \
  && run_id="$(gh run list --workflow publish-tag.yml --branch "iterbar-v$V" --limit 1 --json databaseId --jq '.[0].databaseId')" \
  && test -n "$run_id" \
  && gh run watch --exit-status "$run_id" \
  && test "$(npm view "iterbar@$V" version)" = "$V" \
  && echo "OK iterbar $V"
```

The `iterbar` package page on npm now shows the updated README. Delete the clone and the tarballs:
`rm -rf ~/iterbar-first-publish`.

## 6. Record the release in the Cx profiles

Only after all eight are on npm at `V` (step 5 checks the last one), update the Cx profiles in thyaravind/nos through
a nos PR. In `sites/devroll/cx/profile.md`, move the five to `published`, clear `activation_blockers` and update the other
lines that say they aren't published (its notes and next steps). In `sites/iterbar/cx/profile.md`, update the lines
that say the framework packages aren't published yet.

## The iterbar README in the same release

`iterbar`'s README (`products/iterbar/bare/README.md`) is its npm page, and it reaches npm only with an `iterbar`
release. So the version-bump PR (step 2 of [Before you start](#before-you-start)) also updates it for the packages
now being on npm:

- Remove the "What's on npm today" note under the opening command.
- In **Add the bar to your app**, remove the "Waits on the unpublished packages" note, and start with the installs:
  `npm install --save-dev @iterbar/vite`, plus `npm install @iterbar/react` or `npm install @iterbar/svelte` for
  the `Variants` components. Keep "Try the bar today, from a Devroll checkout" only as a contributor route, or move
  it to the repository README.
- Extend the quick start, or add a second one, that ends with feedback left in the bar on the app's own dev page,
  replacing the HTTP test comment. Test it from npm in a new folder after the release.
- In **Packages**, list all eight as released together at one version, and drop the sentence that says the framework
  packages aren't on npm.

## Every later release: OIDC only

From the second version on, nothing is published by hand:

1. In one reviewed PR, set every Iterbar `package.json` version (nine from 0.4.0, with `@iterbar/controls`) to the new version (with any README updates)
   and merge it.
2. For 0.4.0 only, the first release of `@iterbar/controls`: a maintainer claims its name with the `0.0.0`
   placeholder (the one hand publish, which carries no code). Add its trusted publisher (the root README, Publishing
   packages) only once `@iterbar/variants` is on npm at the new version, then push the controls tag straight away:
   npm expires a trusted publisher that hasn't completed a publish within 2 days of being added, so the controls run
   must finish publishing inside that window. Also check, before the first tag, that the five framework packages'
   trusted publishers (step 4 above) haven't expired.
3. Push the tags in release order, waiting for each run to publish before the next: `iterbar-core-v<version>`,
   `iterbar-cli-v<version>`, `iterbar-variants-v<version>`, `iterbar-controls-v<version>`, `iterbar-bar-v<version>`, `iterbar-vite-v<version>`,
   `iterbar-react-v<version>`, `iterbar-svelte-v<version>`, then `iterbar-v<version>`.
4. The workflow refuses a tag whose Iterbar dependencies aren't on npm at that version yet, so a tag pushed out of
   order fails before publishing anything. Re-run it from the workflow's manual dispatch, on that tag, once the
   packages it needs are out.

The publish job uses the repository's OIDC identity and no npm token, and npm adds provenance to each version.
