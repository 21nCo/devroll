# iterbar

Iterbar is a dev-mode bar for iterating on a web UI with a local coding agent. In your running dev page you switch
between design variants of a section and point at an element to leave a comment (on the variant you prefer, say); the
feedback goes, with runtime evidence (the element, its source location, a screenshot, the variants shown), to a coding
agent such as Claude Code, Codex or Cursor through an MCP server. The agent changes the code and answers in the same
thread, and you see its replies and statuses live in the bar.

```bash
npx iterbar init --agent claude
```

That one command sets a project up for your agent (`claude`, `codex`, `cursor` or `all`): it installs the `iterbar`
agent skill and registers the Iterbar MCP server (for Codex it prints the `config.toml` lines to add instead).
Requires Node.js 22.13 or newer.

> **What's on npm today.** The agent side is: this package, the command line (`@iterbar/cli`) and the contracts
> (`@iterbar/core`). The browser side isn't yet: the Vite plugin that shows the bar (`@iterbar/vite`) and the React
> and Svelte `Variants` components (`@iterbar/react`, `@iterbar/svelte`). So the quick start below uses only what's
> on npm and ends with your agent answering a test comment; the bar itself runs from a Devroll checkout until those
> packages are released ([Add the bar to your app](#add-the-bar-to-your-app)).

## Quick start: your agent's first reply

About a minute, with Iterbar entirely from npm and [Claude Code](https://code.claude.com/docs/en/setup) installed
and signed in, in bash or zsh, in a new empty folder outside any Git repository, so no repository
config is in play (for an existing project, see [Commands](#commands) and the setup guide). If you registered an
`iterbar` server in your own user scope, use step 4's command without a session, which loads only this folder's
`.mcp.json`. The steps use Claude Code; the
[setup guide](https://github.com/21nCo/devroll/blob/main/products/iterbar/skills/iterbar/references/setup.md) covers
Codex and Cursor.

1. Set the project up:

   ```bash
   npx iterbar init --agent claude
   ```

   This writes the `iterbar` server to `.mcp.json` and installs the skill in your user skills folder
   (`--scope project` puts it in `.claude/skills` instead).

2. Start the Iterbar daemon and leave it running:

   ```bash
   npx iterbar dev
   ```

   It keeps the feedback in `.iterbar/` (which comes with its own `.gitignore`) and writes its address and token to
   `.iterbar/daemon.json`. Once the bar is in your app, the Vite plugin starts the daemon for you.

3. In a second terminal, in the same folder, leave a test comment. The bar normally sends feedback; here it goes
   straight to the daemon's HTTP API:

   ```bash
   node --input-type=module -e '
   import { readFileSync } from "node:fs";
   const daemon = JSON.parse(readFileSync(".iterbar/daemon.json", "utf8"));
   const body = new FormData();
   body.set("feedback", JSON.stringify({ schemaVersion: 2, kind: "comment", text: "Test comment: please reply to it.", pageUrl: "http://localhost:5173/", target: null, activeVariants: [], screenshotUnavailableReason: null, evidenceWindow: null }));
   const response = await fetch(`http://${daemon.host}:${daemon.port}/feedback`, { method: "POST", headers: { authorization: `Bearer ${daemon.token}` }, body });
   console.log(response.status, (await response.json()).id);
   '
   ```

   It prints `201` and the new item's id, such as `fb_0mx23oldh_0000`.

4. Have your agent answer it. Start `claude` in the folder, accept the project's `iterbar` server when Claude Code
   asks, and paste this, with the id from step 3:

   ```text
   Use the iterbar MCP tools to read Iterbar feedback item <id>, reply to it, and set it to done.
   ```

   Or run it without a session. This starts every server `.mcp.json` lists, so use it in a folder where that is only
   `iterbar`, as in a fresh folder after step 1:

   ```bash
   claude -p --mcp-config .mcp.json --strict-mcp-config --allowedTools "mcp__iterbar__list_feedback mcp__iterbar__get_feedback mcp__iterbar__reply mcp__iterbar__set_status" -- "Use the iterbar MCP tools to read Iterbar feedback item <id>, reply to it with one short sentence, and set it to done. Don't edit any files."
   ```

5. Read the answer, with the same id:

   ```bash
   cat .iterbar/feedback/<id>/feedback.json
   ```

   The item's `status` is now `done` and `replies` holds the agent's reply. With the bar, that reply shows up in the
   comment's thread on the page.

Stop the daemon with Ctrl+C. When you leave feedback in the bar, the prompt to paste is the one `init` printed.

## Add the bar to your app

> **Waits on the unpublished packages.** `@iterbar/vite`, `@iterbar/react` and `@iterbar/svelte` are not on npm
> yet, so `npm install` can't add them. Until they are, try the bar in a Devroll checkout (below).

The bar is mounted by the Iterbar Vite plugin, which also starts the daemon in `vite dev`; `vite build` contains no
Iterbar runtime. A Vite app adds `iterbar()` to its plugins, and a SvelteKit app also imports the bar's client from
`src/hooks.client.ts`:

```ts
// vite.config.ts
import { iterbar } from "@iterbar/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [iterbar()], // SvelteKit: [sveltekit(), iterbar()]
});

// src/hooks.client.ts (SvelteKit only)
import "@iterbar/vite/client";
```

The slots whose variants the bar switches come from the `Variants` components for
[React](https://github.com/21nCo/devroll/blob/main/products/iterbar/react/README.md) and
[Svelte](https://github.com/21nCo/devroll/blob/main/products/iterbar/svelte/README.md). The
[Vite plugin's README](https://github.com/21nCo/devroll/blob/main/products/iterbar/vite/README.md) covers its
options and source locations.

### Try the bar today, from a Devroll checkout

The example apps run the bar from the repository's own packages. With Node.js 22.13 or newer and the pnpm version
the repository pins (`npm install --global pnpm@11.16.0`):

```bash
git clone https://github.com/21nCo/devroll.git
cd devroll
pnpm install
pnpm --filter "@iterbar/example-vite-react^..." build
pnpm --filter @iterbar/example-vite-react dev
```

Open the page Vite prints: the bar loads, and the plugin starts the daemon for the example's folder,
`products/iterbar/examples/vite-react`. To have an agent answer what you leave there, set that folder up with the
checkout's own command line (inside the checkout, `npx iterbar init` stops, because the plugin's nested copy of the CLI
is one npx can't run), then start your agent in that folder and paste the prompt `init` printed:

```bash
node products/iterbar/cli/dist/cli.js init --agent claude --root products/iterbar/examples/vite-react
```

A SvelteKit example is in
[`products/iterbar/examples/sveltekit`](https://github.com/21nCo/devroll/tree/main/products/iterbar/examples/sveltekit).

## Troubleshooting

- **The MCP tools fail with `daemon_unavailable`.** No daemon serves the project. Run `npx iterbar dev` in the
  project root, or, with the Vite plugin, open the dev page: the plugin starts the daemon when the bar loads. The
  agent must run in that same root (Cursor's entry passes `--root ${workspaceFolder}`). If a daemon is already
  running there and the tools still fail, read the error's message (a daemon that stops answering gives the same
  code) and restart that daemon.
- **The test comment fails with `ECONNREFUSED` or can't read `.iterbar/daemon.json`.** The daemon isn't running in
  this folder: start step 2 again, from the folder you run step 3 in. If `iterbar dev` then reports a held store
  lock, follow the next entry.
- **`iterbar dev` says `.iterbar/store.lock is held by process <pid>`.** Another daemon already serves the project:
  another `iterbar dev`, or a dev server with the Vite plugin. Use that one, or stop it first. If that process isn't
  Iterbar, an Iterbar process died and its pid was reused: delete the lock file it names.
- **Claude Code doesn't show the `iterbar` tools.** A server from `.mcp.json` needs your approval once. Run
  `claude mcp get iterbar` in the project (it starts the server it shows, so read the `iterbar` entry in `.mcp.json`
  first): `Pending approval` means start `claude` there and accept it, and
  `Rejected` means a settings file lists `iterbar` in `disabledMcpjsonServers`; remove that entry (the
  [setup guide](https://github.com/21nCo/devroll/blob/main/products/iterbar/skills/iterbar/references/setup.md#checking-and-approving-the-project-server-in-claude-code)
  lists the files).
- **Claude Code refuses the server, or exits when given `--mcp-config`.** An organization can manage which MCP
  servers Claude Code may use; then servers outside that list, and the step 4 command without a session, can be
  blocked. Ask your administrator to allow `iterbar`.
- **`init` kept an existing skill or server entry.** It keeps one that differs from its own (some older entries it
  wrote itself are updated; [Commands](#commands) has the exact rules); pass `--force` to replace it, or `--dry-run`
  to see what it would change.
  It refuses to write through a linked file or folder it finds, even with `--force` (the CLI's known limits cover
  the exceptions).
- **Codex doesn't see the server.** `init` prints an `[mcp_servers.iterbar]` table instead of editing Codex's config:
  add it to `config.toml` in `$CODEX_HOME` (default `~/.codex`), then start Codex.
- **`npx iterbar` says npm ran the command again instead of `@iterbar/cli`.** The project has a copy of the CLI nested
  in its `node_modules` (inside another package), which npx can't run. Install it in the project, as the message says:
  `npm install --save-dev @iterbar/cli@<version>`, at the same version as `iterbar`.
- **Anything else fails on start.** Check `node -v`: Iterbar needs Node.js 22.13 or newer.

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

The `iterbar` command runs the Iterbar command line at exactly this package's version: the copy installed in the
project when it is that version, or else one npm fetches the first time, as `npx` would (with your npm settings).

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

```bash
npm install iterbar
```

Installing `iterbar` as a library installs only the contracts and zod; the command line and its dependencies (the MCP
SDK, ws) are fetched only when the command runs. The root export is the Iterbar contracts package, `@iterbar/core` (protocol version 2), at the same version: zod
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
Svelte `Variants` components (`@iterbar/react`, `@iterbar/svelte`) are in the repository and not yet on npm (see
[Add the bar to your app](#add-the-bar-to-your-app)).

Source: [21nCo/devroll](https://github.com/21nCo/devroll/tree/main/products/iterbar).
