---
title: Packages
description: Find the Review command and SDK entry points.
---

Install `devroll` or `@devroll/cli` for the executable. Install `@devroll/review` for the SDK.

| Import | Responsibility |
| --- | --- |
| `@devroll/review` or `/core` | Contracts, policy, coordinator, validation, artifacts, and rendering. |
| `/cli` | Command executor. |
| `/github` and `/context-composio` | Git snapshots, GitHub publication, and Linear context. |
| `/harness-codex`, `/harness-claude-code`, `/harness-cli` | Adapters for installed executables. |
| `/testing` | Fixtures and evaluation functions. |
| `/gate`, `/diffpanel` | Live gate decision and validated verdict projection. |

Each slash-prefixed entry is a subpath of `@devroll/review`.
