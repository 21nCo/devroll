---
title: GitHub Action and publication
description: Run the credential-free pull request gate and publish separately.
---

The composite Action installs a pinned `@devroll/cli` outside the checkout, checks the exact event head, and runs a single Codex review with `--gate`. Its exit status is the gate result. Use Git and Docker with the pinned images and a trusted inference proxy.

See the [complete workflow and publisher setup](https://github.com/21nCo/devroll/blob/main/packages/review/docs/github-action.md). Keep publication in a separate trusted job and use the review job's status for required CI.
