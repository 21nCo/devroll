---
title: Migrating a project
description: Adopt Devroll while preserving existing startup and data paths.
---

Preserve existing scripts and Compose data. `devroll ps` replaces `devfn status`. Use `devroll dev` for commands such as `init`, `setup`, and `restart`. Existing `devfn.config.*` still works. Rename it to `devroll.config.*` if desired, then review and trust it again. The rename leaves ports, identities, and state paths in place. Run `npx devroll dev init`, inspect confirmed and proposed detections, then edit the manifest until every command, dependency, port, profile, and health check is explicit. Run `npx devroll doctor --trust` and resolve prerequisites and exact-port collisions before the first start.

Back up any pre-existing path named by `environmentOutputs[].path`; Devroll overwrites configured outputs and does not restore previous contents. Inspect the resolved Compose configuration as well: Devroll derives the Compose project name from the project prefix and worktree owner, so a project-scoped named volume can resolve to a new, empty volume. Back up existing database contents before the first start. Start with a minimal profile, compare behavior against manual startup, then add full, OAuth, test, or docs profiles. Verify that `npx devroll down` preserves databases and volumes before making it the daily workflow.

To roll back, run `down` (and `down --runtime <name>` for each runtime `runtimes` lists), inspect the configured runtime directory and output paths, and remove only Devroll-generated files that did not replace user content. Then remove the manifest and resume the preserved scripts. The [source migration guide](/docs/reference/migration) gives the complete checklist.
