# ADR-0001 — First-release decisions

Accepted for the original advisory release in September 2026. Updated for Devroll 0.1.0.

- Review ships as `@devroll/review`. Its root is the core API. `devroll review` is the command and the Action installs a pinned `@devroll/cli`. The Devroll family has a common version and needs Node.js 22.13.0 or newer.
- Local Review defaults to advisory output. The CLI's `--gate` option checks eligibility from the live run and returns success only after validation, persistence, and cleanup. Configuration and report schema version 1 retain advisory mode.
- PR runs use committed base configuration and policy. The head can tighten panel policy. The GitHub Action runs one Codex review using the pinned image and an inference-only proxy. Local runs can use configured Codex, Claude Code, or generic CLI adapters where supported.
- Single report and panel formats keep their existing identities. Reports default to 30-day retention. Transcripts are opt-in and default to seven days, as do test logs. Operators can shorten retention.
- Publication is a separate trusted operation. GitHub reporting uses neutral checks. The Action's gate exit controls the workflow result.
- Review writes configuration to `.devroll/review/` and retains compatibility reads from `.reviewfn/`. It selects one folder per tree.
