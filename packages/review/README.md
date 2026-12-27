# Devroll Review

Devroll Review, formerly ReviewFn, reviews a change between committed revisions. It checks the evidence behind the findings and saves a JSON and Markdown report. Run it locally for advice or use a live gate to require a ready verdict.

## Local review

Install `devroll` on Node.js 22.13.0 or newer. You also need Git, Docker, the pinned test image, and a supported Codex CLI. The generated config selects the `requirements` profile and reads the local API key from `CODEX_API_KEY`. Use [configuration](docs/configuration.md) to select another supported setup.

```sh
devroll review init
docker pull node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5
devroll review preflight --base origin/main --head HEAD
devroll review --base origin/main --head HEAD
devroll review report
```

Review the generated `config.json` and `policy.json` before running preflight. Review needs the pinned image even with no configured tests. The command compares resolved commits. An uncommitted edit needs to be committed before it can be included.

## Local panel and gates

```sh
devroll review init --panel
# Set the slot harness versions to the versions your installed CLIs report.
devroll review panel --base origin/main --head HEAD --gate --json
devroll review report --panel
```

The template starts with two Codex slots, each pinned to `codex-cli 0.154.0`. Configure Codex, Claude Code, or a trusted generic adapter as needed. Local runs remain advisory by default. With `--gate`, only a complete, validated `ready` verdict can exit 0, after report persistence and cleanup. A complete, valid request for changes or verification exits 5. See [panel options and exit codes](docs/panel.md).

The [pull request Action](docs/github-action.md) runs a single Codex gate with a trusted base policy and an inference proxy. Publish a retained report with `devroll review publish` in a separate trusted job. GitHub publication uses a neutral check.

Review tools served by `devroll mcp` require trust for `config.json` and `policy.json`. Panel review also requires `panel.json`. Review the files, then run `devroll mcp trust FILE...` from the server's starting directory. Trust applies to the exact contents, including when Review reads from the base commit. `devroll mcp trust` keeps the last two versions you trusted, so a review can use a base commit and a branch that changes `panel.json`: check out and trust each one. Saved reports and plain `devroll review` commands need no trust record.

## Configuration and saved reports

Keep config, policy, and optional panel policy together in `.devroll/review/`. Review uses `.reviewfn/` if it finds config there and the new folder has none of the three config files. It prints a warning for a legacy selection. `init` writes into the new folder and refuses to replace the corresponding files in either location. PR review selects the base config independently of the head's panel policy.

Single runs write `output/report.json`, `output/report.md`, and evidence in `output/artifacts/`. Panels write `output/panel-report.json` and `output/panel-report.md` and keep evidence in `artifacts/`. Paths are relative to the selected Review folder. Use `--output DIR` to move the report output. Ignore generated output and artifacts in Git. `devroll review report` can also find default copies in the other folder.

## SDK

Install `@devroll/review` for the SDK. Import core types and functions from the package root or `@devroll/review/core`. The `/cli`, `/github`, `/context-composio`, `/harness-codex`, `/harness-claude-code`, `/harness-cli`, `/testing`, `/gate`, and `/diffpanel` subpaths ship in the same package. Install `devroll` or `@devroll/cli` to get the executable.

- [Configuration](docs/configuration.md)
- [Security and retention](docs/security.md)
- [Report schema](docs/report-schema.md)
- [Panel report schema](docs/panel-report-schema.md)
- [Local adapters](docs/local-harnesses.md)
- [Evaluation data](docs/evaluation.md)
