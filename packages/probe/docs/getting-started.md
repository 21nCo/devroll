# Get started with Devroll Probe

Use Node.js 22.13.0 or newer. Install the CLI and its default browser.

```sh
npm install --global devroll
devroll probe browsers install
```

Start your app. For this example, serve it at `https://shop.localhost` and run:

```sh
devroll probe session start --url https://shop.localhost
SESSION=sess_example # Replace with the printed session ID.
```

To supply project settings, give a config path with `--config devroll.probe.config.ts`.
The default store is `.artifacts/`. Install `@devroll/probe` locally if the config imports `defineConfig` from its contracts subpath. A project config can set browser and capture defaults, choose an artifact store, or define a server to spawn or attach to.

## Run a checked flow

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

The first five checks retry for up to `timeoutMs` (5,000 by default, 1–60,000 allowed). Event checks read captured events once after the prior step settles. Regex fields use JavaScript patterns without flags. A pattern that takes more than one second in a check fails that check. Network checks see redacted URLs. An unknown outcome cannot match a status.

The whole file is checked before browser playback. Invalid checks exit 2 with `E_CONFIG_INVALID`. The first failed check stops playback, saves a failure checkpoint, and writes any report requested in the flow. It exits 1 with `E_ASSERTION_FAILED`. The terminal names the failing step and the retained evidence. JSON includes the checks in `error.details.assertions`. Step names in messages count from one, while `stepIndex` counts from zero. Checks apply to browser flows.

```sh
devroll probe run flow --session "$SESSION" --file flows/checkout.yaml
devroll probe report export --session "$SESSION" --format markdown
devroll probe session stop --session "$SESSION"
```

On failure the checkpoint ID is `chk_failure-step-<n>`, with a numeric suffix if needed to avoid replacing earlier evidence. If the page cannot be saved safely, the check is still reported, the message says that no checkpoint was saved, and `checkpointId` is null. Reports include an Assertions section. Success JSON puts check records in `data.assertions`. Failed checks include `stepIndex`, `command`, `expected`, `actual`, `passed`, and `evidence` for each check performed. `error.details` also includes `checkpointId` and a nullable `reportPath`.

## Other evidence

```sh
devroll probe checkpoint create --session "$SESSION" --name landing
devroll probe audit design --session "$SESSION" --checkpoint chk_landing --json
devroll probe baseline record --session "$SESSION" --checkpoint chk_landing --key home.desktop.chromium.light.1440x900.utc
devroll probe baseline compare --session "$SESSION" --checkpoint chk_landing --key home.desktop.chromium.light.1440x900.utc
```

Run these before stopping the session. A baseline comparison can return a failed comparison while the command itself exits 0.

## Repository fixtures

In a built Devroll checkout, example configurations are under `packages/probe/test/fixtures/`. See `vite-healthy/devroll.probe.config.ts`, `vite-overflow/devroll.probe.config.ts`, `vite-token-drift/devroll.probe.config.ts`, `vite-regression/devroll.probe.config.ts`, `vite-console-error/devroll.probe.config.ts`, and `vite-auth/devroll.probe.config.ts`.

## Scripted results

Probe writes command JSON on stdout on success and stderr on failure. The browser installer writes its own text.

| Exit | Meaning |
| --- | --- |
| 0 | The command completed. A baseline comparison can still report a difference. |
| 1 | A flow check failed or another operational or storage error occurred. |
| 2 | Invalid configuration or invalid MCP arguments. |
| 3 | A session, auth profile, baseline, or action target was missing, or an action target was ambiguous or non-interactable. |
