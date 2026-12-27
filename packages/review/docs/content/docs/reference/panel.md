---
title: Panel review CLI
description: Run a review panel, its exit codes, harness adapters, outputs and report rendering.
---

A local panel runs two stages over the same frozen change. Configure the slots and quorum in `.devroll/review/panel.json`.

```sh
devroll review init
devroll review init --panel
devroll review panel --base main --head HEAD --gate --json
devroll review report --panel
```

Set the slot versions to the versions reported by your installed executables before running the panel. The template pins two Codex slots at `codex-cli 0.154.0`.

Panel preflight failures exit 3. Single-review preflight failures exit 1 in both advisory and gated runs.

The [panel CLI reference](https://github.com/21nCo/devroll/blob/main/packages/review/docs/panel.md) covers options, reports, local adapters, and gate exits. The [panel report schema](/docs/reference/panel-report-schema) describes the stored contract.
