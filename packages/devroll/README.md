# Devroll

Devroll starts local development environments, runs browser flows with checks, and reviews committed changes. These commands bring together tools formerly known as DevFn, ProbeFn, and ReviewFn.

## Install

Requires Node.js 22.13.0 or newer. On Node 22, Probe commands print an "SQLite is an experimental feature" notice on stderr, because they store sessions in Node's built-in SQLite.

```sh
npm install --global devroll
devroll --help
devroll --version
```

To try a command without a global install, use `npx devroll list`. In a folder you do not trust, use the global install. To pin it for a project, use `npm install --save-dev --save-exact devroll@0.2.1`. The bare package runs the `@devroll/cli` of its own version. If that is not installed next to it, the first command has npm fetch it once into `~/.local/share/devroll/cli` (`$XDG_DATA_HOME/devroll/cli` if set, `%LOCALAPPDATA%\devroll\cli` on Windows). It never uses a copy or npm settings from the folder you run it in. When `npx` or another npm command starts it, npm passes the project's settings on as lower-case `npm_config_*` variables, so those do not count. Set a registry of your own in `~/.npmrc` or, except on Windows, as `NPM_CONFIG_REGISTRY`.

## First-time setup

1. From your project's root, preview the development manifest with `devroll dev init`.
2. Write it with `devroll dev init --yes`.
3. Review `devroll.config.ts`, including the commands it will run.
4. Start the environment with `devroll up --trust`. Trust records this file's path and contents.
   The app is now on its own port, such as `http://127.0.0.1:3000`. `devroll ps` prints the address.
5. Optional: serve the app at `https://shop.localhost` instead. See [Local HTTPS names](#local-https-names).
6. Run `devroll probe browsers install` to install Chromium. Add `firefox` or `webkit` to select a different browser.
7. Run `devroll review init` to write Review config and policy. Review needs Git and Docker with the pinned test image below, even when there are no configured tests. The local template uses Codex and reads its API key from `CODEX_API_KEY`.

```sh
docker pull node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5
```

### Local HTTPS names

The manifest from `devroll dev init` has no local name. To add one:

1. Install [Caddy](https://caddyserver.com/docs/install) so that `caddy` is on your `PATH`.
2. Run `devroll dev setup`. Review the requested system changes before accepting.
3. Add a route to `devroll.config.ts` that points at a port, and turn the proxy on in the profile. For the generated `app` port:

   ```ts
   hostnames: { web: { target: "app" } },
   profiles: { default: { processes: ["app"], services: [], proxy: true } },
   ```

4. Stop the running environment with `devroll down`, then run `devroll up --trust --name shop`. It serves `https://shop.localhost`.

Without `--name`, each worktree gets its own address, which contains a hash.

## Development environments

```sh
devroll up
devroll ps
devroll logs --tail 50
devroll doctor
devroll dev url
devroll down
```

Use `devroll dev restart` to replace a runtime and `devroll dev runtimes` to list recorded runtimes. Use `--runtime NAME` to select a named runtime on supported commands. `devroll ps --json` returns processes, services, addresses, and health.

Use `devroll dev ports` to inspect port leases, `devroll dev ports gc` to reclaim dead ones, and `devroll dev ports report --output ports.json` to save a report. `devroll dev attach docs --port 4173` holds a local name for a server already on port 4173. Stop the attach command to release it. The `domains`, `oauth-relay`, `forward-443`, and `tunnel` subcommands manage registered domains, an OAuth relay, HTTPS forwarding, and nonproduction tunnel bindings. `devroll dev proxy restart` starts the shared local proxy again with the same routes; on macOS and Linux, run it once after an update from 0.1.x to take the proxy settings through a socket file instead of a port. Windows keeps the port. Start with `devroll dev --help`.

## Browser flows and evidence

Start a session against your running app. These examples use `https://shop.localhost`; without a local name, use the address `devroll ps` prints. No config file is needed. Copy the printed session ID into `SESSION`.

```sh
devroll probe session start --url https://shop.localhost
SESSION=sess_example # Replace with the ID printed above.
devroll probe run flow --session "$SESSION" --file flows/checkout.yaml
devroll probe session list
devroll probe events network --session "$SESSION" --limit 20 --json
devroll probe report export --session "$SESSION" --format markdown
devroll probe session stop --session "$SESSION"
```

Save this complete example as `flows/checkout.yaml`. It assumes your app has a checkout page with a `#place-order` button and shows a confirmation in its `h1`.

```yaml
version: 1
steps:
  - command: page.open
    url: https://shop.localhost/checkout
  - command: expect.visible
    selector: "#place-order"
  - command: page.act
    action: click
    selector: "#place-order"
  - command: expect.text
    selector: h1
    equals: Order confirmed
  - command: expect.noConsoleErrors
  - command: checkpoint.create
    name: checkout
  - command: report.export
    format: markdown
```

| Browser flow check | Fields | Passes when |
| --- | --- | --- |
| `expect.url` | Exactly one of `equals`, `contains`, `matches` | The current URL satisfies the match. |
| `expect.visible` | Exactly one of `selector`, `query` | At least one match is visible. |
| `expect.hidden` | Exactly one of `selector`, `query` | No match is visible. |
| `expect.text` | Exactly one of `selector`, `query` and exactly one of `equals`, `contains` | The first match has the expected text after trimming and collapsing whitespace. |
| `expect.count` | `selector` and a nonnegative integer `equals` | The number of matches is exact. |
| `expect.network` | Exactly one of `urlContains`, `urlMatches`. Optional `method`, `status`, and nonnegative integer `min` (default 1). | Enough requests match since the flow began. Status takes a number or `2xx` through `5xx`. |
| `expect.noConsoleErrors` | Optional `since: flow` (default) or `since: step` | No console or page errors were captured in the flow or during the previous step. |

The first five checks retry for up to `timeoutMs` (5,000 by default, 1–60,000 allowed). Event checks read captured events once after the prior step settles. Regex fields use JavaScript patterns without flags. Network checks see redacted URLs. An unknown outcome cannot match a status.

The whole file is checked before browser playback. Invalid checks exit 2 with `E_CONFIG_INVALID`. The first failed check stops playback, saves a failure checkpoint, and writes any report requested in the flow. It exits 1 with `E_ASSERTION_FAILED`. The terminal names the failing step and the retained evidence. If no report is requested, the report path is null. JSON includes the checks in `error.details.assertions`. Step names in messages count from one, while `stepIndex` counts from zero. Checks apply to browser flows.

Use `devroll probe help` for page actions, checkpoints, design audits, visual baselines, and auth profiles. Run independent CLI steps against a server you start separately, or keep a configured server owned by a resident MCP connection. See the [Probe guide](https://github.com/21nCo/devroll/blob/main/packages/probe/docs/getting-started.md) for setup and evidence examples.

Probe hides the secrets it recognizes, but checkpoint files can still hold some: Probe looks for known names and forms, and a secret without them stays readable. Do not share or commit them.

## Review a change

```sh
devroll review preflight --base main --head HEAD
devroll review --base main --head HEAD
devroll review --base main --head HEAD --gate
devroll review report
```

Both refs must resolve to commits. Local runs are advisory by default. Add `--gate` to require a live, complete, validated `ready` verdict and successful finalization. A valid run that asks for changes or verification exits 5 in gate mode. Use `--json` to read the verdict, coverage, and retained report path. When the result includes `diffpanel`, pass it as `devrollVerdict` to Diffpanel's `publish_review` tool. Diffpanel adds it alongside decisions for the same repository and commit. In a bundle it appears under the bundle's main report.

For a local panel, run `devroll review init --panel`, configure the slots in `.devroll/review/panel.json`, then run `devroll review panel --base main --head HEAD`. The panel can use configured Codex, Claude Code, or trusted CLI slots. The template uses two Codex slots. Set their executable versions to match your installation. Panel gates require both stages to reach quorum and require full change coverage.

## Pull request Action

The composite Action runs a single Codex review with `--gate` against the exact event head. Keep the workflow on the trusted base branch. Use a fresh Linux runner with Docker and an inference-only Responses API proxy that the Codex container can reach. Set the repository variable `DEVROLL_CODEX_PROXY_URL` to its URL. In the base commit's `.devroll/review/config.json`, keep the Codex adapter and set `inference.auth` to `action-proxy` with an explicit model. Remove `inference.credentialEnv` and any `harness.executable` override.

Save this as `.github/workflows/devroll-review.yml`. Replace both occurrences of `REPLACE_WITH_TRUSTED_DEVROLL_SHA` with the same full commit SHA for the Action and its Dockerfile. Use the exact released CLI version for that revision.

```yaml
name: Devroll review

on:
  pull_request_target:
    types: [opened, synchronize, reopened]

permissions:
  contents: read

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - name: Prepare review images
        shell: bash
        run: |
          docker pull node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5
          curl --fail --silent --show-error --location \
            https://raw.githubusercontent.com/21nCo/devroll/REPLACE_WITH_TRUSTED_DEVROLL_SHA/packages/review/docker/harness-codex/Dockerfile \
            | docker build -t reviewfn-codex:0.154.0 -

      - name: Check out the PR head
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false

      - name: Run the Devroll gate
        id: devroll
        uses: 21nCo/devroll/packages/review/action@REPLACE_WITH_TRUSTED_DEVROLL_SHA
        with:
          version: '0.2.1'
          base: ${{ github.event.pull_request.base.sha }}
          head: ${{ github.event.pull_request.head.sha }}
          pull-request: ${{ github.event.pull_request.number }}
          codex-api-base-url: ${{ vars.DEVROLL_CODEX_PROXY_URL }}

      - name: Upload review artifacts
        if: always()
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: devroll-review-${{ github.event.pull_request.number }}-${{ github.run_id }}-${{ github.run_attempt }}
          path: ${{ runner.temp }}/devroll-review-output
```

The Action installs `@devroll/cli` outside the checkout with install scripts disabled. The CLI reads policy from the trusted base. Keep provider and publishing credentials out of this job. Use a separate trusted job for `devroll review publish`, with the retained report, repository, PR number, and expected head. The publisher checks the current PR head and writes a neutral GitHub check. Use the gate job's status for required CI. [Action and publication reference](https://github.com/21nCo/devroll/blob/main/packages/review/docs/github-action.md)

## MCP setup

Run registration from the project you intend to use. Set the client's server working directory to that project or launch the client from it.

```sh
claude mcp add devroll -- npx -y devroll mcp
codex mcp add devroll -- npx -y devroll mcp
```

`devroll mcp` serves tools over stdio. Clients can discover the catalog, development, Probe, and Review tools with `tools/list`. For example, call `devroll_ps` with `{}` or `devroll_probe_run_flow` with `{"sessionId":"sess_example","file":"flows/checkout.yaml"}`.

The server binds to its starting directory. Explicit tool paths must resolve inside that workspace. Probe tools act on a session in the artifact folder it was started in or last listed from. Agent tools require recorded trust for Dev manifests and for the exact Probe and Review configuration they use.

Review the files, then run `devroll mcp trust FILE...` from the server's starting directory. Edits require trust again. Trust covers the file you name, not the files it imports, so read those too. Review runs that use configuration from a base commit check the contents at that commit. `devroll mcp trust` keeps the last two versions you trusted, so a review can use a base commit and a branch that changes `panel.json`: check out and trust each one. The Probe-only MCP server uses the same record over stdio and TCP. Plain `devroll probe` and `devroll review` commands need no trust record. Flow files and saved reports need no trust.

Probe tools open `http`, `https`, `file`, `data` and `about` addresses. A local page can load files only from the folder where the MCP server started, including through links, frames, popups and scripts. Known limit: local pages need Chromium or WebKit, because Playwright cannot apply this limit in Firefox. Plain `devroll probe` commands set no limit.

Only the CLI can record trust, install browsers, set up HTTPS, open public tunnels, and publish reviews.

## Configuration and state

| Area | Files and defaults |
| --- | --- |
| Development | Init writes `devroll.config.ts`. Discovery searches the closest directory first, then its ancestors. In each directory, `devroll.config.*` wins over `devfn.config.*`. If both exist there, the CLI names the ignored legacy file on stderr. For either name the order is `.ts`, `.js`, `.mjs`, `.cjs`, `.json`. Use `--config PATH` to select a file explicitly. State stays in `$XDG_STATE_HOME/devfn` or `~/.local/state/devfn`. Project receipts and runtime files use `.devfn/` by default. |
| Probe | Give `--config devroll.probe.config.ts` when using a config. The default artifact store is `.artifacts/`. Use `session list` and `events` with `--artifact-root PATH` to read a different store. Keep saved auth profiles private. |
| Review | Config, policy, and optional panel policy live in `.devroll/review/`. Review picks one whole config directory per tree. Single defaults to `output/report.json` and `output/report.md`, with its evidence under `output/artifacts/`. Panel reports use `output/panel-report.json` and `output/panel-report.md`, with evidence under `artifacts/`. Ignore generated output and artifacts in Git. |

Renaming a Dev manifest preserves its instance identity and state paths. After a rename or edit, inspect the file and record trust again with `--trust`.

## Old names

| Previous use | Devroll equivalent |
| --- | --- |
| `devfn up`, `devfn down`, `devfn status` | `devroll up`, `devroll down`, `devroll ps` |
| `devfn setup`, `devfn attach`, `devfn restart` | `devroll dev setup`, `devroll dev attach`, `devroll dev restart` |
| `probefn …` | `devroll probe …` |
| `reviewfn review …`, `reviewfn panel …` | `devroll review --base REF --head REF …`, `devroll review panel …` |
| Importing `@devfn/cli` | `@devroll/dev/cli` |
| Other `@devfn/*` SDK imports | `@devroll/dev/*` with the same name, for example `@devroll/dev/core` |
| `@probefn/cli` executable | `devroll probe …` |
| Older Probe SDK imports | The matching `@devroll/probe/*` subpaths, including `@devroll/probe/cli` for the executor |
| Importing `reviewfn` or `@superfunctions/reviewfn-core` | `@devroll/review` |
| Importing `@superfunctions/reviewfn-cli` | `@devroll/review/cli` |
| Other `@superfunctions/reviewfn-*` SDK imports | `@devroll/review/*` with the same name, for example `@devroll/review/github` |
| `@harnessfn/core` SDK imports | `@devroll/harness` and the corresponding subpaths |

The `devfn` executable alias warns on stderr and remains available for one release. Existing `devfn.config.*` manifests are still read. Old Probe config names still work when passed explicitly. For this release, Review reads `.reviewfn/` when the new folder has no config, policy, or panel file. Move Review config files together. `DEVFN_*`, `PROBEFN_*`, `REVIEWFN_*`, and existing stored identifiers keep their names. Unified MCP uses `devroll_probe_*` names. `devroll probe mcp serve` keeps the old `probefn_*` names for one release.

## Product catalog

```sh
devroll list --json
```

```ts
import { findTool, tools } from "devroll";

console.log(tools.map(tool => tool.name));
console.log(findTool("iterbar")?.packageName);
```

The catalog lists Diffpanel and Iterbar. It exports `tools`, `findTool`, `DevrollTool`, and `DevrollToolStatus`. Importing it needs no CLI dependencies.

## Packages

| Package | Contents |
| --- | --- |
| `devroll` | CLI front door and catalog |
| `@devroll/cli` | Installed CLI and MCP command |
| `@devroll/dev` | Local environment SDK |
| `@devroll/probe` | Browser evidence and flow SDK |
| `@devroll/review` | Review SDK and CLI API |
| `@devroll/harness` | Local agent CLI adapters and process helpers |
| `@devroll/tools` | MCP tool host |

[Source and documentation](https://github.com/21nCo/devroll)

## License

MIT
