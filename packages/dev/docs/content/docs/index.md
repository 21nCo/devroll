---
title: Devroll
description: One worktree, its own running stack.
---

Devroll runs each worktree's local stack on its own ports and URLs. One command starts your native app processes and Docker Compose services, waits until they're ready, and gives each a stable URL (`.localhost` by default), so several worktrees can run side by side on their own ports and, unless you configure sharing, their own data.

Requires Node.js 22.13.0 or newer. The development SDK is `@devroll/dev`.

```sh
npm install --save-dev devroll
```

Then run it with `npx devroll` (or `npm exec devroll --`). [Getting started](/docs/getting-started) walks through the first run.

Start with [getting started](/docs/getting-started), then define a [manifest](/docs/configuration) and run a [profile](/docs/lifecycle). Read [trust and exposure](/docs/security) before loading a manifest or opening a public port. Existing projects can follow the [migration guide](/docs/migration).

Devroll runs your stack locally. It doesn't deploy, build browser extensions, or replace Docker Compose, Wrangler or Xcode: it starts them through adapters.
