# Agent Consumption

Devroll Probe is designed so coding agents can consume the framework in two ways:

- `CLI` for shell-driven workflows and CI
- `MCP` for long-lived tool-based interaction

Both surfaces are local-first and operate on the same artifact tree and canonical TypeScript contracts.

## When To Use The CLI

Use CLI JSON mode when:

- a human or script needs a deterministic shell command
- CI needs a reproducible command line
- an agent is operating in a terminal-first environment

Example:

```bash
devroll probe page find --session sess_healthy --query "Save button" --json
```

Session, flow, and evidence commands return a common JSON envelope. Success goes to stdout and errors go to stderr.

- success: `{"ok": true, "schemaVersion": "1.0", "data": ..., "warnings": []}`
- failure: `{"ok": false, "schemaVersion": "1.0", "error": ...}`

Humans may use the concise non-JSON output, but agents should prefer `--json`.

## When To Use MCP

Use MCP when:

- the agent needs a persistent tool surface
- multiple page/session actions should share runtime state
- the host supports MCP tool calling directly

Start the server from the repository root:

```bash
devroll mcp
```

The compatibility server is `devroll probe mcp serve --stdio`. It serves the older `probefn_*` names. Both servers require trust for the exact Probe config inside the folder where the server started. This applies over stdio and TCP.

Review the config, then run `devroll mcp trust devroll.probe.config.ts` from that folder. Record trust again after edits. Trust does not cover files the config imports, so read those too. Plain Probe commands, flow files, and tools that read saved evidence need no trust record.

Both servers open `http`, `https`, `file`, `data` and `about` addresses. A local page can load files only from the folder where the server started, including through links, frames, popups and scripts. Known limit: local pages need Chromium or WebKit, because Playwright cannot apply this limit in Firefox. Plain Probe commands set no limit.

## MCP tools

The MCP surface mirrors the core browser/session operations:

- `devroll_probe_session_list`
- `devroll_probe_session_start`
- `devroll_probe_session_stop`
- `devroll_probe_auth_profile_save`
- `devroll_probe_page_open`
- `devroll_probe_page_find`
- `devroll_probe_page_act`
- `devroll_probe_checkpoint_create`
- `devroll_probe_page_get_console`
- `devroll_probe_page_get_network`
- `devroll_probe_page_get_page_errors`
- `devroll_probe_page_get_layout_report`
- `devroll_probe_page_design_audit`
- `devroll_probe_baseline_record`
- `devroll_probe_baseline_compare`
- `devroll_probe_report_export`
- `devroll_probe_run_flow`

Tool results preserve the same logical fields that the CLI JSON mode returns, with MCP transport wrapping layered around that payload.

That includes `devroll_probe_run_flow`, so an agent can execute the same repo-relative flow files through either surface depending on whether it is operating through a shell or a long-lived MCP session.

CLI example:

```bash
devroll probe run flow --session sess_console_error --file packages/probe/test/fixtures/vite-console-error/flows/trigger-error.yaml --json
```

## Recommended Agent Loop

For debugging:

1. Start or attach to a local session.
2. Open the page.
3. Act on the page using `page.find` or `page.act`.
4. Capture a checkpoint.
5. Pull console, page-error, and network evidence.
6. Export a report tied to local artifacts.

For design review:

1. Start a local session for the fixture or app under test.
2. Capture a checkpoint.
3. Run `audit design`.
4. Inspect findings and warnings.
5. Record or compare a baseline when needed.

## Auth Profiles

Agents can save a reusable local auth profile from any session that has browser storage state:

```bash
devroll probe auth profile save --session sess_auth --profile customer-admin --json
```

That profile is stored locally under `.artifacts/auth-profiles/` and can be loaded into future config-backed sessions with `--auth-profile`.

## Local-First Constraint

Agents should assume:

- artifacts live on local disk
- report export is local
- baseline registry is local
- design audits are local
- session orchestration is local

If the target app calls remote APIs, that is outside Devroll Probe itself. The framework does not require a remote Devroll Probe service.

## Event paging

The three MCP event tools accept `{sessionId, limit?, cursor?}`. They return `events`, parallel `provenance` entries with `relativePath` and `lineNumber`, and `nextCursor`. Use the returned cursor with the same tool and session until it is null. A cursor is valid only in the server process that issued it. A full final page can require an extra empty call.

CLI event reads use `--offset` and return `nextOffset`. Both surfaces default to 100 events and accept 1–1,000. Pages are capped at 1 MiB. A record that cannot fit returns `E_STORAGE_CAP_EXCEEDED`. During paging, new appends may become visible.

Use `devroll probe report export --session sess_example --format json --artifact-only --json` or set `artifactOnly: true` on `devroll_probe_report_export` to return a small result with the report path and inclusion details.
