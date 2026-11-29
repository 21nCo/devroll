# iterbar

Iterbar is a dev-mode bar for iterating on a web UI with a local coding agent. In your running dev page you switch
between design variants of a section and point at an element to leave a comment (on the variant you prefer, say); the
feedback goes, with runtime evidence (the element, its source location, a screenshot, the variants shown), to a coding
agent such as Claude Code, Codex or Cursor through an MCP server. The agent changes the code and answers in the same
thread, and you see its replies and statuses live in the bar.

## Install

```bash
npx iterbar init --agent claude   # set a project up for your agent (or codex, cursor, all)
npm install iterbar               # the Iterbar contracts: import ... from "iterbar"
```

The `iterbar` command runs the Iterbar command line at exactly this package's version: the copy installed in the
project when it is that version, or else one npm fetches the first time, as `npx` would (with your npm settings).
Installing `iterbar` as a library installs only the contracts and zod; the command line and its dependencies (the MCP
SDK, ws) are fetched only when the command runs. Requires Node.js 22.13 or newer.

## Quick start

1. Add the bar to your dev server. The bar is mounted by the Iterbar Vite plugin, which also starts the daemon with
   `vite dev`; a SvelteKit app also imports its client from `src/hooks.client.ts`. The slots whose variants the bar
   switches come from the `Variants` components for React and Svelte. The plugin and the components are in the
   [repository](https://github.com/21nCo/devroll/tree/main/products/iterbar) and not yet on npm: until they are, use
   them from a Devroll checkout (see the [Vite plugin's README](https://github.com/21nCo/devroll/blob/main/products/iterbar/vite/README.md)
   and the [example apps](https://github.com/21nCo/devroll/tree/main/products/iterbar/examples)).
2. Set the project up for your agent, in the project root:

   ```bash
   npx iterbar init --agent claude   # or codex, cursor, all
   ```

   For Codex, `init` prints an `[mcp_servers.iterbar]` table instead of writing one: add it to Codex's `config.toml`
   (in `$CODEX_HOME`, default `~/.codex`) before you start Codex.

3. Open your app's dev page, leave feedback in the bar, and paste the prompt `init` printed into your agent. The
   agent reads the feedback through the MCP tools `list_feedback`, `get_feedback`, `get_batch`, `wait_for_feedback`
   and `list_slots`, and answers with `reply` and `set_status`.

`npx iterbar dev` starts the daemon on its own, without a dev server: agents can then read and answer the stored
feedback, but no page shows the bar.

## Commands

```text
iterbar init [--agent <name>] [--scope user|project] [--root <directory>] [--force] [--dry-run]
iterbar dev [--root <directory>]
iterbar mcp [--root <directory>]
```

| Command | What it does |
| --- | --- |
| `init` | Sets a project up once: installs the `iterbar` agent skill into the agent's skills folder, registers the MCP server and prints the prompt to paste into the agent. `--agent` is `claude` (default), `codex`, `cursor` or `all`; `--scope user` (default) installs the skill for you, `--scope project` into `.claude/skills` or `.cursor/skills` (Codex's copy always goes in your user folder, `$CODEX_HOME/skills` or `~/.codex/skills`). It keeps an existing skill or server entry that differs unless you pass `--force`, except an entry an earlier `init` wrote in the older `npx -y @iterbar/cli mcp` form, or a pinned `npx -y iterbar@<version> mcp` that this run pins to its own version, which it updates; `--dry-run` prints what would change. Linked files and folders are covered in the CLI's known limits. |
| `dev` | Starts the Iterbar daemon for a project and runs it until interrupted. It listens on a random port of 127.0.0.1 and writes its address and token to `<root>/.iterbar/daemon.json`. |
| `mcp` | Runs the MCP server on stdin and stdout for a coding agent. Its tools read and answer the feedback through the project's daemon (the Vite plugin's, or the one `iterbar dev` runs); until one runs they report `daemon_unavailable`. |

Every command takes `--root <directory>` (default: the current directory) and `--help`. `init` writes Claude Code's
server entry in `<root>/.mcp.json` and Cursor's in `<root>/.cursor/mcp.json` (Cursor's adds `--root ${workspaceFolder}`).
The entry runs the project's own `iterbar` command when `<root>/node_modules` has one (`npx -y iterbar mcp`); otherwise,
when `init` itself came from the npm registry through npx, that version (`npx -y iterbar@<version> mcp`); otherwise
the CLI file with `node`, by its absolute path. Codex keeps MCP servers in `config.toml` in `$CODEX_HOME` (default
`~/.codex`), which `init` does not edit: it prints an `[mcp_servers.iterbar]` table to add, with `--root` and `cwd`
set to the project (it runs the project's `iterbar` file with `node` when the project has one). The
[setup guide](https://github.com/21nCo/devroll/blob/main/products/iterbar/skills/iterbar/references/setup.md) covers
registering the server by hand.

To run the command line without a download, or by its path (`node node_modules/@iterbar/cli/dist/cli.js`, as some MCP
setups need), install it in the project with `npm install --save-dev @iterbar/cli`. That gives the project the
`iterbar` command and the agent skill (`node_modules/@iterbar/cli/skills/iterbar`). `npx iterbar` runs whatever the
project's local `iterbar` link points to (this package's command, which runs a project copy only when it is the same
version, or the installed CLI at whatever version it is), so keep the two at one version.
`node node_modules/@iterbar/cli/dist/cli.js` always runs the installed CLI.

## Library

The root export is the Iterbar contracts package, `@iterbar/core` (protocol version 2), at the same version: zod
schemas and TypeScript types for feedback, the page variants registry, the daemon's HTTP and WebSocket messages, and
the `.iterbar/` directory layout. It is browser-safe.

```ts
import { feedbackSchema, parseMessage, parseVariantParam, readPageApi } from "iterbar";

// Validate a feedback record (version 1 input is upgraded first; another major version throws).
const feedback = parseMessage(feedbackSchema, JSON.parse(text), "feedback");

// Read the variants selected in the page URL (?iterbar=hero:b,pricing:a).
const { selections } = parseVariantParam(new URL(location.href).searchParams.get("iterbar"));

// Switch a slot through the page API that the variants registry installs on window.__ITERBAR__.
readPageApi()?.select({ schemaVersion: 2, slot: "hero", variant: "b" });
```

`parseMessage` throws `UnsupportedSchemaVersionError` (`code: "unsupported_schema_version"`) for another major protocol
version and `InvalidMessageError` (`code: "invalid_message"`) for any other mismatch. The Node.js path helpers for
`.iterbar/` (`iterbarPaths`, `feedbackRecordPath` and others) are the `@iterbar/core/node` subpath, which comes from
`@iterbar/core` itself: install it next to `iterbar` at the same version to import it.

## Documentation

- [Setup guide](https://github.com/21nCo/devroll/blob/main/products/iterbar/skills/iterbar/references/setup.md):
  npm projects with no global `iterbar` command, registering the MCP server by hand for you or for the whole project,
  checking it with `claude mcp get iterbar`, and approving the project's server in Claude Code
- [MCP tools](https://github.com/21nCo/devroll/blob/main/products/iterbar/skills/iterbar/references/tools.md): every
  tool's inputs, results and errors
- [The agent skill](https://github.com/21nCo/devroll/blob/main/products/iterbar/skills/iterbar/SKILL.md)
- [CLI](https://github.com/21nCo/devroll/blob/main/products/iterbar/cli/README.md), including its known limits, and
  [contracts](https://github.com/21nCo/devroll/blob/main/products/iterbar/core/README.md)
- [Vite plugin](https://github.com/21nCo/devroll/blob/main/products/iterbar/vite/README.md)

## Upgrading from 0.1

Before 0.2.0 this package was the command line itself.

- `npx iterbar ...`, and the MCP entries that `iterbar init` wrote (`npx -y iterbar@0.1.0 mcp`), work as before.
- `node_modules/iterbar/dist/cli.js` is gone. A setup that runs the CLI by that path installs the command line in the
  project (above) and uses `node_modules/@iterbar/cli/dist/cli.js` instead; `npx iterbar init` registers the right
  one.
- The feedback store and the daemon, `iterbar/store` and `iterbar/daemon`, are kept: they re-export
  `@iterbar/cli/store` and `@iterbar/cli/daemon`, so they need `@iterbar/cli` installed next to `iterbar` (it is an
  optional peer dependency). New code can import from `@iterbar/cli` directly.

## Packages

`iterbar`, `@iterbar/core` and `@iterbar/cli` are released together, always at one version.

| Package | What it is |
| --- | --- |
| `iterbar` | The front door: the `iterbar` command and the contracts as `import "iterbar"` |
| `@iterbar/core` | The contracts that `iterbar` re-exports, with the `@iterbar/core/node` path helpers |
| `@iterbar/cli` | The command line that `npx iterbar` runs: the daemon, the MCP server, `init` and the agent skill |

The Vite plugin (`@iterbar/vite`), the bar (`@iterbar/bar`), the slot registry (`@iterbar/variants`) and the React and
Svelte `Variants` components (`@iterbar/react`, `@iterbar/svelte`) are in the repository and not yet on npm.

Source: [21nCo/devroll](https://github.com/21nCo/devroll/tree/main/products/iterbar).
