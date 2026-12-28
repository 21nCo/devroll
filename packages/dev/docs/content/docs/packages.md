---
title: Packages
description: Find the public development SDK entry points.
---

| Package | Responsibility |
| --- | --- |
| `@devroll/dev/cli` | Command executor, initialization, diagnostics, lifecycle, and JSON receipts. |
| `@devroll/dev/core` | Dependency plans, journals, receipts, rollback, and diagnostics. |
| `@devroll/dev/config` | Manifest discovery, validation, digest trust, and policy. |
| `@devroll/dev/ports` | Lock-protected machine port leases, reconciliation, and reports. |
| `@devroll/dev/processes` | Native process supervision, logs, readiness, and ownership. |
| `@devroll/dev/compose` | Worktree-scoped Docker Compose infrastructure. |
| `@devroll/dev/proxy` | Shared Caddy route control for `.localhost` and registered development-domain names. |
| `@devroll/dev/testing` | Fixture manifests, temporary projects and fake listeners for testing Devroll integrations. |

`@devroll/dev` exposes these SDK subpaths. Install `devroll` or `@devroll/cli` for the executable. Use the CLI for the supported end-to-end workflow; lower-level packages are for integrations that preserve Devroll's identity, trust, and ownership contracts. The CLI, core, ports, processes, Compose and proxy packages have guides under [reference](/docs/reference); `@devroll/dev/config` follows the [configuration](/docs/configuration) contract.
