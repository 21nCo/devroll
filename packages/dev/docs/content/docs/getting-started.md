---
title: Getting started
description: Initialize, trust, inspect, and start a local profile.
---

Devroll needs Node.js 22.13.0 or newer. Install `devroll` in the repository and run it with `npx devroll`. `init` previews detected configuration; review it before accepting generated files. For a `dev` or `start` script, `init` writes an `app` process that is ready only when `/` answers HTTP 200 (60 s timeout) and publishes `DEVFN_URL_APP`, so `devroll dev url app` prints its address. For `vite [dev|serve] [flags]` it runs Vite through `npm exec --offline` (or `corepack pnpm exec`) with `--host 127.0.0.1 --port {{env.PORT}} --strictPort`, replacing any `--host` of the script; for `next dev|start [flags]` it keeps the script and adds `--hostname 127.0.0.1` (Next reads `PORT`). Scripts with a port flag, `--`, shell syntax, a `pre`/`post` hook, a Vite flag with a space-separated value (write `--mode=staging`), `--strictPort`, or a Next host flag stay on the package-manager script with `PORT` and a `// REVIEW:` line. Check the readiness path, expected status and port handling against your app. The first load of any manifest needs `--trust`, even for JSON, because it can declare lifecycle commands. Trust is bound to the path and digest. Review and trust it again after an edit or rename.

```sh
npm install --save-dev devroll
npx devroll dev init
# Review the preview, then write the manifest:
npx devroll dev init --yes
# Review devroll.config.ts before trusting it.
npx devroll up --trust
npx devroll dev setup
npx devroll ps --json
npx devroll logs app
npx devroll down
```

Profiles containing public processes or ports also require `--allow-public` on every start. `up --json` emits one lifecycle receipt with state, instance and invocation IDs, allocations, managed resources, and resolved URLs. Read-only commands return structured command data in JSON mode; failures use stable `DEVFN_*` codes and exit nonzero. `npx devroll dev restart` checks the profile, registered domains, and replacement ports before stopping a ready instance, then starts it again from the current working tree; if that start fails, the previous processes are not relaunched.

Runtime files default to `.devfn/` with owner-only permissions. If the manifest configures `environmentOutputs`, inspect and back up any pre-existing target file before starting: Devroll overwrites configured outputs and cannot restore their former contents. See the [migration guide](/docs/migration).
