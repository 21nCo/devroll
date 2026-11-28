# iterbar

Iterbar is a dev-mode bar for switching design variants, annotating UI and sending feedback with runtime evidence to
local coding agents. This package is its front door: the `iterbar` command, and the Iterbar contracts as its root
import.

```bash
npx iterbar init --agent claude   # or codex, cursor, all: installs the skill and registers the MCP server
npx iterbar mcp                   # the MCP server (what init registers)
npx iterbar dev                   # the daemon, when no Iterbar dev-server plugin starts it
```

The `iterbar` command runs the Iterbar command line, [`@iterbar/cli`](https://www.npmjs.com/package/@iterbar/cli), at
exactly this package's version: the copy installed in the project when there is one, or else through npm, exactly as
`npx @iterbar/cli@<version>` runs it (npm fetches it the first time, with your npm settings). Its help, commands and
options are the CLI's; see the [CLI's README](https://github.com/21nCo/devroll/blob/main/products/iterbar/cli/README.md)
and the agent skill's
[setup guide](https://github.com/21nCo/devroll/blob/main/products/iterbar/skills/iterbar/references/setup.md).

```ts
import { feedbackSchema, parseMessage } from "iterbar";

const feedback = parseMessage(feedbackSchema, JSON.parse(text), "feedback");
```

The root export is [`@iterbar/core`](https://www.npmjs.com/package/@iterbar/core), which this package pins to its own
version. Installing `iterbar` installs only that and zod: the CLI and its dependencies (the MCP SDK, ws) come with
`@iterbar/cli`, which nothing installs unless you ask for it. For the Node.js path helpers, import
`@iterbar/core/node`.

`iterbar`, `@iterbar/core` and `@iterbar/cli` are released together, always at one version.

## A project install of the CLI

To run the CLI without a download, or by its path (`node node_modules/@iterbar/cli/dist/cli.js`, as some MCP setups
need), install it in the project:

```bash
npm install --save-dev @iterbar/cli
```

That gives the project the `iterbar` command and the agent skill (`node_modules/@iterbar/cli/skills/iterbar`). The
`iterbar` command of this package runs that copy when it is the same version.

## `iterbar/store` and `iterbar/daemon`

Before 0.2.0 this package was the command line itself, with the feedback store and the daemon as `iterbar/store` and
`iterbar/daemon`. Both entries are kept: they re-export `@iterbar/cli/store` and `@iterbar/cli/daemon`, so they need
`@iterbar/cli` installed next to `iterbar` (it is an optional peer dependency). New code can import from
`@iterbar/cli` directly.

## Upgrading from 0.1

- `npx iterbar ...`, and the MCP entries that `iterbar init` wrote (`npx -y iterbar@0.1.0 mcp`), work as before.
- `node_modules/iterbar/dist/cli.js` is gone. A setup that runs the CLI by that path installs `@iterbar/cli` and uses
  `node_modules/@iterbar/cli/dist/cli.js` instead; `npx iterbar init` registers the right one.
- `iterbar/store` and `iterbar/daemon` need `@iterbar/cli` installed (above).
