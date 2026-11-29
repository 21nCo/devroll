---
# Growth profile for Iterbar (iterbar.com). Read by the growth workflows
# (Skillplane skills 21n/growth-instrumentation, 21n/growth-landing-iteration).
# A workflow asks once for any field marked `ask`, then writes the answer here.
# No secrets in this file: record only where a secret lives.
profile_version: 1
product:
  name: Iterbar
  slug: iterbar
  site: https://iterbar.com
  app: none # a local developer tool; there is no hosted app or account
  one_liner: A dev-mode bar for your running web app that sends your UI feedback, with runtime evidence, to your coding agent and shows its replies in place.
  category: Developer tools for coding agents (MCP)
  pricing: free, MIT licensed
  open_source: https://github.com/21nCo/devroll/tree/main/products/iterbar
audience:
  primary: Developers who build web UIs with a local coding agent (Claude Code, Codex, Cursor) and a Vite, React or SvelteKit dev server
  secondary: Designers and product people who review a running dev build next to the developer and want their comments to reach the agent as-is
  jobs_to_be_done:
    - Point at an element in the running page and have the agent change the code behind it, without describing where it is
    - Compare design variants of a section in the browser and send the one I prefer to the agent
    - Give the agent what it needs to act on a UI comment (source location, screenshot, console and network evidence) without copy and paste
    - See the agent's replies and progress on each comment without leaving the page
activation:
  north_star: Weekly projects where an agent answers Iterbar feedback
  signup: none # no accounts; a project starts with `npx iterbar init`
  activation_moment: An agent answers Iterbar feedback for the first time in a project, through the MCP server (a stored agent `reply`, or a `set_status` that changes the item's status)
  activation_window_days: 7
  measurement: proxies only # owner decision: Iterbar's packages send no telemetry
  events:
    landing_cta: ask # name it when the landing is built (for example `install_command_copied`, `github_link_clicked`)
    signup: not applicable (no accounts)
    activation: not measured (proxies only)
  proxies:
    - npm weekly downloads of `iterbar`, `@iterbar/cli` and `@iterbar/core` (https://api.npmjs.org/downloads/point/last-week/<package>)
    - GitHub stars on 21nCo/devroll
    - landing CTA clicks in PostHog
  baseline: # week of 22-28 Nov 2026, read 29 Nov 2026
    npm_weekly_downloads:
      iterbar: 678
      "@iterbar/cli": 477
      "@iterbar/core": 653
    github_stars: 1
  activation_blockers:
    - "@iterbar/vite, @iterbar/react and @iterbar/svelte (and @iterbar/bar and @iterbar/variants, which they depend on) are not on npm, so a project that installs from npm alone can't show the bar yet. Today the agent loop works from npm, and the bar runs only from a Devroll checkout."
brand:
  voice: Plain and specific, real numbers, no hype words; every claim must be something the released packages do
  typeface: Twenty One Native (@21n/fonts), as in the bar
  colors: ask
  assets: ask
repo:
  github: 21nCo/devroll
  base_branch: main
  path: products/iterbar
  readme: products/iterbar/bare/README.md # the `iterbar` package's README, which is its npm page; it reaches npm only with a release
  packages:
    published:
      - iterbar # the front door: `npx iterbar` and `import ... from "iterbar"`
      - "@iterbar/core"
      - "@iterbar/cli"
    not_yet_published:
      - "@iterbar/vite"
      - "@iterbar/react"
      - "@iterbar/svelte"
      - "@iterbar/bar"
      - "@iterbar/variants"
  release: tag-driven, npm trusted publishing (OIDC) through .github/workflows/publish-tag.yml; see README.md "Publishing packages"
  commands:
    validate: pnpm validate
    test: pnpm exec turbo run test --filter=iterbar --filter=@iterbar/cli
landing:
  github: 21nCo/21n
  base_branch: dev
  path: landing/iterbar # being built; not in the repo as of 29 Nov 2026
  status: not live (iterbar.com returned HTTP 522 and iterbar.21n.site did not resolve on 29 Nov 2026)
  package: ask
  framework: ask
deploy:
  production:
    host: iterbar.com
    cloudflare_account: 21n (production only; the owner deploys by hand) # the zone is on this account
    worker: ask
    auto_deploy: never by a workflow
  development:
    host: https://iterbar.21n.site
    cloudflare_account: 21n-dev
    worker: ask
  previews:
    cloudflare_account: 21n-dev only
    indexing: x-robots-tag noindex on every non-production host
analytics:
  posthog:
    # Project keys are public but never committed: secret scanners flag them. Builds read them from env.
    production:
      project: Iterbar
      project_id: ask
      project_key_env: ask
      api_host: ask
    development:
      project: Iterbar dev
      project_id: ask
      project_key_env: ask
      api_host: ask
    query_access: private # never written here, since this repo is public; workflows take it from the owner's private notes
  package_telemetry: none # owner decision: the npm packages never phone home
  search_console: ask
accounts:
  # This repo is public: account and connection details for the workflows live outside it.
  npm: packages published by the devroll publish workflow through trusted publishing; no npm token exists
  cloudflare: 21n-dev for previews and the dev site; production is the owner's
budget:
  monthly_new_spend_usd: 0
  per_run_cap_usd: 0
  paid_tools_allowed: false
autopublish:
  allowed:
    - Docs and README changes in 21nCo/devroll after review (they reach npm only with the next approved release)
    - Deploy previews to the 21n-dev account
  needs_owner:
    - Any npm release that isn't already approved
    - Production deploys of iterbar.com
    - Any public post, registry listing or awesome-list entry (on hold)
    - Any spend
competitors: ask
ledger:
  runs: Skillplane routine-run-logger
  trials: the growth workflows' local ledger (GROWTH_LEDGER)
---

# Iterbar growth profile

This file tells the growth workflows what is specific to Iterbar. The workflows
themselves (Skillplane skills `21n/growth-instrumentation` and
`21n/growth-landing-iteration`) know nothing about the product.

## What activation means here

A project is activated when a coding agent answers Iterbar feedback in it for
the first time through the Iterbar MCP server: a stored agent reply, or a
`set_status` call that changes an item's status (one that repeats the current
status records nothing). The north star counts, each week, the projects where
an agent answered feedback that week (active projects, so a project counts in
every week it gets an answer, not only in the week it activated).

The owner decided Iterbar's packages carry no telemetry, so nothing reports
that event. It stays `not measured (proxies only)`. Read the proxies instead:

- npm weekly downloads of `iterbar`, `@iterbar/cli` and `@iterbar/core`.
  `@iterbar/cli` downloads are the closest to real use: the `iterbar` command
  fetches it the first time it runs on a machine (npx keeps it in its cache
  after that), and the MCP server that `iterbar init` registers runs it. CI
  installs and mirrors count too, so read trends, not absolutes.
- GitHub stars on 21nCo/devroll.
- Landing calls to action in PostHog, once the landing at
  [iterbar.com](https://iterbar.com) is built and instrumented.

## What blocks activation

Iterbar's agent side is on npm; its browser side isn't. The Vite plugin, the
bar and the React and Svelte `Variants` components are still private
workspace packages, so someone who installs from npm can set up the agent and
answer feedback, but can't show the bar in their own app. Until those packages
are released, the README's quick start ends with an agent answering a test
comment, and the bar runs only from a Devroll checkout.

## Open items for the owner

- Release the browser-side packages (`@iterbar/vite`, `@iterbar/react`,
  `@iterbar/svelte`, with `@iterbar/bar` and `@iterbar/variants`). Each new
  name needs its `0.0.0` placeholder published by hand and a trusted
  publisher added on npm before its first tag (README.md, "Publishing
  packages").
- Fill in the `ask` fields: PostHog project ids, key variables and API hosts
  for "Iterbar" and "Iterbar dev", the landing's package, framework and
  Workers, the landing CTA event names, brand colors and assets, Search
  Console, and the competitor list.
