# Devroll Probe

Devroll Probe, formerly ProbeFn, runs browser flows and collects local evidence. Use it to capture page state, find console and network errors, compare visual baselines, and check expected behavior.

## Start a session and run a flow

Use Node.js 22.13.0 or newer and install `devroll`. On Node 22, Probe commands print an "SQLite is an experimental feature" notice on stderr, because they store sessions in Node's built-in SQLite.

```sh
devroll probe browsers install
devroll probe session start --url http://127.0.0.1:4173
SESSION=sess_example # Replace with the printed session ID.
devroll probe run flow --session "$SESSION" --file flows/checkout.yaml
devroll probe events console --session "$SESSION" --limit 10 --json
devroll probe report export --session "$SESSION" --format markdown
devroll probe session stop --session "$SESSION"
```

Start the app first. Pass `--config devroll.probe.config.ts` to use project settings or start a configured dev server. A URL supplied with the config attaches to that URL. Explicit old config paths still work. The [example config](devroll.probe.config.ts.example) shows the fields for running a local Vite server. Install `@devroll/probe` in the project before using that example's `defineConfig` import.

Browser flows use `expect.*` checks for URLs, visibility, text, counts, network requests, and console or page errors. A failed check stops playback, saves a checkpoint, and exits 1. See the [complete flow and check table](docs/getting-started.md#run-a-checked-flow).

## Read evidence

```sh
devroll probe session list
devroll probe checkpoint create --session "$SESSION" --name checkout
devroll probe audit design --session "$SESSION" --checkpoint chk_checkout
devroll probe report export --session "$SESSION" --format json --artifact-only --json
```

Use `events console`, `events network`, or `events page-errors` to read saved events. Use `--limit` and `--offset` to page through events, and follow the returned `nextOffset` until it is null. `session list` and `events` accept `--artifact-root PATH`; the default is `.artifacts`. Give those commands the store root. The artifact root printed at start identifies an individual run directory.

Artifact-only export writes a full report and returns its path, trace reference, and included evidence. This keeps long event lists out of the response. Keep the artifact store and saved auth profiles private.

**Keep checkpoints private.** Probe hides the secrets it recognizes, but checkpoint files can still hold some: Probe looks for known names and forms, and a secret without them stays readable. Do not share or commit them.

## MCP and SDK

Start `devroll mcp` from your project to use `devroll_probe_*` tools. The compatibility command `devroll probe mcp serve --stdio` retains the old `probefn_*` tools. Both servers require recorded trust for Probe configuration, including over TCP. Review the config, then run `devroll mcp trust devroll.probe.config.ts` in the server's starting directory. Record trust again after edits. Flow files and plain Probe commands need no trust record.

Both servers open `http`, `https`, `file`, `data` and `about` addresses. A local page can load files only from the folder where the server started, including through links, frames, popups and scripts. Known limit: local pages need Chromium or WebKit, because Playwright cannot apply this limit in Firefox. Plain Probe commands set no limit.

Use a resident MCP session when a configured server must stay owned across calls. For a sequence of independent CLI commands, use a server that you run separately and the default artifact store.

Install `@devroll/probe` to use the SDK. Import `defineConfig` from `@devroll/probe/contracts`, persisted readers from `@devroll/probe/core`, and the runtime from `@devroll/probe/mcp-server`. Browser binaries are installed explicitly.

- [Getting started](docs/getting-started.md)
- [Artifacts and quotas](docs/artifacts.md)
- [Baseline comparisons](docs/baselines.md)
- [MCP and event cursors](docs/agent-consumption.md)
- [macOS app flows](docs/macos-flows.md)

## Verify a packed installation

After building the Devroll package family, run these from the repository root. The first command packs and verifies the CLI and SDK. The second checks an existing consumer installation.

```sh
node packages/probe/scripts/verify-distribution.mjs
node packages/probe/scripts/installed-cli-consumer.mjs "$consumer_directory"
```

Pass `--browser` to the distribution verifier on a Chromium runner. For native verification, stage both macOS helpers built from the same commit, check their architectures in the native job, and pass `--require-native`.
