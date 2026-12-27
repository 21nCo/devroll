# Panel review

A panel review runs several harness slots over one frozen change and combines their findings into one panel report. The panel policy, slot identity, quorum and report contract are described in the [panel report schema](panel-report-schema.md). This page covers the CLI.

## Commands

```sh
devroll review init --panel
devroll review panel --base REF --head REF [--since SHA] [--issue KEY] [--pull-request N] [--panel FILE] [--output DIR] [--trusted-config-from-base] [--json]
devroll review report --panel [--input FILE]
devroll review publish --input .devroll/review/output/panel-report.json --repository OWNER/REPO --pull-request N --head SHA
```

- `devroll review init --panel` writes `.devroll/review/panel.json` and refuses to overwrite an existing file. The template has a general stage-1 slot, which also extracts requirements, and a general stage-2 slot, both on the Codex harness. Each slot's `harness.version` is the exact version the harness reports, such as the output of `codex --version`. Update it to match the installed harness; a run that reports another version never counts.
- `devroll review panel` loads `.devroll/review/config.json`, `.devroll/review/policy.json` and `.devroll/review/panel.json`. In GitHub Actions, or with `--trusted-config-from-base`, it reads them from the base revision, and a head copy of the panel policy may only tighten the base copy. It reviews a private snapshot of the repository at the head commit. `--since` names an earlier reviewed commit. Slots review only the change since that commit (a delta panel) when the panel policy sets `incremental: "delta"`; the `init --panel` template sets `"full"`, under which every slot reviews the whole change and `--since` only records the commit in the report. `--issue` selects the issue for context adapters. `--pull-request` binds the run to a pull request, as in 0.1. `--panel FILE` reads the panel policy from another repository-relative path.
- `devroll review report --panel` re-renders a stored panel report (`.devroll/review/output/panel-report.json` by default) after checking its structure. Without `--panel`, it renders a 0.1 `report.json`.
- `devroll review publish` accepts a panel report as well as a 0.1 report. A panel report publishes under the `panel` profile only, as one summary comment and one neutral `Devroll review / panel` check. Publishing the same run again updates them; a canceled run is never published. The panel summary has its own comment marker and check ID, so a 0.1 report never replaces it, even under a profile named `panel`. Publication stays a separate, credentialed job.

## Outputs

The run writes `panel-report.json` and `panel-report.md` to the output directory (`.devroll/review/output` by default). Its evidence, including each slot's redacted output, the context manifest and the stored panel report, is kept in the content-addressed store under `.devroll/review/artifacts`, with the retention the policy sets. The two report copies have the same report retention (the smaller of the config and policy `reportDays`): each run expires old artifacts and copies, and idle stores need the scheduled cleanup described in [security](security.md). Add both directories to the repository's ignore rules. Several repositories or checkouts may share one absolute `--output`: each run replaces the pair there, and the copies' retention record, `.panel-report-copies`, lives in the output directory with them, so whichever repository cleans up next expires them correctly. Writes and cleanup of that directory take its `.panel-report.lock`; the [security](security.md) page describes what to do with a lock a crashed run left behind.

Without `--json`, a finalized run prints Markdown. With it, the result includes `report` (absolute path), `runId`, `coverage`, and `verdict`. A gated result includes `gate` with `passed` and `reason`. A validated result can include a redacted Diffpanel projection. Failures print JSON diagnostics to stderr. A saved canceled report can still produce stdout. A snapshot cleanup failure can turn a provisional exit 0, 2, or 5 into exit 1 and suppress the report output.

## Exit codes

Local panel runs are advisory by default. Add `--gate` to require complete live coverage, both stage quorums, a validated `ready` verdict, and successful finalization. Delta-only coverage cannot pass the full-change gate.

Single and panel gates require the original checkout's `HEAD` commit to resolve at the start and remain the same at finalization, even if `--head` is a different full commit ID.

The panel and single review commands share the exit codes below. A single review's preflight failure exits 1 in both advisory and gated runs. Exit 3 is specific to panel preflight.

| Code | `devroll review panel` | Single review (`devroll review --base … --head …`) |
| --- | --- | --- |
| 0 | Advisory run completed with full coverage and quorum, or the gate passed. | Advisory review completed, or the gate passed. |
| 1 | Usage, invalid gate evidence, operational, execution, storage, retention, or cleanup failure. | The same failures, plus preflight failure or advisory cancellation. |
| 2 | Incomplete coverage or unmet quorum. | Gated review with incomplete coverage. |
| 3 | Panel preflight failure, including a held report lock or a gated policy that requires unsupported gate commands or verifier slots. | — |
| 4 | Cancellation. A retained canceled report is ineligible for publication. | Gated cancellation. |
| 5 | A complete, valid gated run returned `changes_requested` or `needs_verification`. | Same as panel. |

## Harness adapters

A slot's adapter comes from the following table. All three ship with `@devroll/review`. Install the selected executable separately.

| `harness.adapter` | Package | Export |
| --- | --- | --- |
| `codex` | `@devroll/review/harness-codex` | `CodexHarnessAdapter` |
| `claude-code` | `@devroll/review/harness-claude-code` | `ClaudeCodeHarnessAdapter` |
| `cli` | `@devroll/review/harness-cli` | `CliHarnessAdapter` |

A `cli` slot runs any agent CLI that reads a prompt and writes JSON. It names its `executable` and a `profile` that the panel policy's `profiles` declares, and the profile sets the argv template, the prompt and output channels, the environment allowlist, the model reporting and the profile's declared capabilities. No profile ships as a default. See the [local adapter examples](local-harnesses.md). A `cli` slot missing its profile or executable is invalid (`REVIEWFN_PANEL_SCHEMA`), and a `cli` slot never runs the configuration file's `harness.executable`. The `cli` adapter refuses pull-request review (`REVIEWFN_PR_AUTH_REQUIRED`), as `claude-code` does, and a refused slot's harness is never preflighted or run.

The CLI constructs each adapter once with `{ executable?, environment, repositoryRoot }`. The executable is passed only to the adapter that `config.harness` names. An absolute executable inside the repository under review is refused. A slot whose adapter package is not installed fails preflight with `REVIEWFN_HARNESS_NOT_INSTALLED`. An adapter outside the table fails with `REVIEWFN_HARNESS_UNSUPPORTED`. A package that does not export a matching adapter fails with `REVIEWFN_HARNESS_LOAD_FAILED`. For an adapter other than the configured harness, the adapter contract version is read from its capabilities before any preflight. Verifier slots are not run by this release, so their adapters are not loaded.

## Report rendering

The Markdown report shows:

- the run summary: run ID, reviewed head, base, coverage, verdict and finding counts;
- coverage limits;
- a table with each slot's stage, lens, harness, model (marked unverified when the harness reports none) and terminal state, with the reasons for a `void` run, for a `collapsed` run the slot whose identity it shares, and the run's limitations;
- the requirements summary, when the panel extracted requirements;
- reported findings, grouped by severity and then by file. Each finding shows its origins, its verification verdict, its on-base label (also present on base, new in this change, or not checked against base) and each piece of evidence it or its verification cites, with its kind, description and location (code anchor, source anchor, test receipt or artifact), so a finding without its own anchor can still be located;
- dropped and suppressed findings, with their reasons, in a collapsed section;
- the gate receipts.

`renderPanelMarkdownReport` in `@devroll/review/core` produces this rendering, and the GitHub summary uses the same text.
