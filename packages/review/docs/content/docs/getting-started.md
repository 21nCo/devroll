---
title: Getting started
description: Install Devroll Review and run a local advisory review.
---

Devroll Review requires Node.js 22 or newer, Git, a supported Codex CLI, and Docker for approved tests. Install the CLI as a development dependency in the repository being reviewed:

```sh
npm install --save-dev devroll
npx devroll review init
docker pull node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5
npx devroll review preflight --base origin/main --head HEAD --issue ENG-123
npx devroll review --base origin/main --head HEAD --issue ENG-123
```

`init` creates versioned `.devroll/review/config.json` and `.devroll/review/policy.json`. Review and edit them before running inference. `preflight` checks adapter, harness, model/auth, Docker, policy, and context compatibility. `review` captures committed revisions and writes `.devroll/review/output/report.json`, `.devroll/review/output/report.md`, and content-addressed evidence under `.devroll/review/output/artifacts` (or `<output>/artifacts` when `--output` is set). Ignore generated output and artifacts in the consumer repository.

The local CLI also supports `render --input report.json`, `report` (re-render the stored `report.json`) and `evaluate --input evaluation.json`. To run a multi-harness review panel, `init --panel` writes a `.devroll/review/panel.json` template, `panel --base REF --head REF` runs it and writes `.devroll/review/output/panel-report.json` and `panel-report.md`, and `report --panel` re-renders the stored panel report; see the [panel reference](/docs/reference/panel). `publish` is a separate command for a trusted GitHub job. The [CLI source](https://github.com/21nCo/devroll/blob/main/packages/review/src/cli/main.ts) lists the current flags. Use [configuration](/docs/reference/configuration) for adapters, model authentication, test argv, and retention settings.

For a setup without connected services, use only the `repository-markdown` context adapter. For Linear, configure `composio-linear` with an explicit account, expected workspace, and issue key. Never put credential values into the config files; `credentialEnv` records an environment variable name.
