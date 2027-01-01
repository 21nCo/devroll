# iterbar

Iterbar is a dev-mode bar for iterating on a web UI with a local coding agent. In your running dev page you switch
between design variants of a section and point at an element to leave a comment (on the variant you prefer, say); the
feedback includes the element, the active variants, a screenshot when available, and source locations for stamped
React and Svelte elements. A coding agent such as Claude Code, Codex or Cursor receives it through an MCP server.
The agent changes the code and answers in the same thread, and you see its replies and statuses live in the bar.

```bash
npx iterbar init --agent claude
```

That one command sets a project up for your agent (`claude`, `codex`, `cursor` or `all`): it installs the `iterbar`
agent skill and registers the Iterbar MCP server (for Codex it prints the `config.toml` lines to add instead).
Requires Node.js 22.13 or newer.

## Quick start: leave feedback in your dev page

Start in an empty folder outside any Git repository, with Node.js 22.13 or newer and
[Claude Code](https://code.claude.com/docs/en/setup) installed and signed in. The
[setup guide](https://github.com/21nCo/devroll/blob/main/products/iterbar/skills/iterbar/references/setup.md)
also covers Codex and Cursor.

1. Install Vite and Iterbar and register the MCP server:

   ```bash
   npm init -y
   npm install --save-dev "vite@^7.3.8" @iterbar/vite @iterbar/cli
   npx iterbar init --agent claude --scope project
   ```

   This writes the server to `.mcp.json` and installs the skill in `.claude/skills`.

2. Add `vite.config.mjs`:

   ```js
   import { iterbar } from "@iterbar/vite";
   import { defineConfig } from "vite";

   export default defineConfig({ plugins: [iterbar()] });
   ```

   Add `index.html`:

   ```html
   <!doctype html>
   <html lang="en">
     <head><meta charset="utf-8"><title>Iterbar demo</title></head>
     <body><main><h1>Hello from Vite</h1></main></body>
   </html>
   ```

3. Run `npx vite --host 127.0.0.1` and open the local URL Vite prints. The plugin starts the Iterbar daemon
   when the bar loads. If the toolbar is collapsed, click the Iterbar logo to expand it. Choose **Comment**,
   click the heading, type “Please make this heading friendlier”, and press **Send**.

4. In a second terminal in the same folder, start `claude` and approve this project's Iterbar MCP server if prompted.
   If you already have an Iterbar server configured for your user account, run
   `claude --mcp-config .mcp.json --strict-mcp-config` to load just the demo's server. If your organization manages
   MCP configuration, start `claude` normally with an administrator-provisioned server for the demo folder.
   Paste the prompt printed by `init` so the agent can read the feedback and reply. Open **Inbox** in the bar to see
   the reply on the page.

Stop Vite with Ctrl+C when you finish.

### Reloads and unsent comments

You can keep commenting while your agent edits the code:

- A comment you are writing comes back after a page reload in the same tab, and drafts saved in the tray come back too,
  for up to 7 days, without their screenshot and dev state. They stay in your browser until you send them. Unsaved
  changes to a draft and replies in a thread are not kept.
- If a reload or a daemon error cuts a send short, the comment stays open with **Retry**. Retrying an unchanged comment
  doesn't file it twice while the same daemon runs and remembers it (its last 1,000 sends).
- When an edit needs a full reload while a comment is open, waiting in the tray or being sent, the bar holds it and
  shows **Update ready, reload**. Click it when you're ready. Hot updates still apply at once, and a restart of the dev
  server still reloads the page.

The [bar's README](https://github.com/21nCo/devroll/blob/main/products/iterbar/bar/README.md) has the details and limits.

## Add the bar to your app

The plugin requires Vite `^7.3.8`. In a compatible app, install it as a dev dependency:

```bash
npm install --save-dev @iterbar/vite
```

For `Variants` components, run `npm install @iterbar/react` in React 18 or 19 apps, or
`npm install @iterbar/svelte` in apps using Svelte `^5.57.3`.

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

### Dev controls

Dev controls are buttons, choices, switches and readouts that the page registers in code, beside the handler each one
runs ("+ Urgent ask (mock)", "Signed-in role", "Offline mode"). The bar's **Dev** button opens them in a sheet, and the
agent lists, runs and reads them through the MCP server (`list_controls`, `run_control`, `get_control_state`). Install
`@iterbar/controls` and register controls from your app's own code:

```bash
npm install @iterbar/controls
```

```ts
import { registerDevControl } from "@iterbar/controls";

registerDevControl(
  { id: "network.offline", label: "Offline mode", group: "Network", kind: "toggle" },
  (offline) => network.setOffline(offline),
);
```

In every `vite build`, `iterbar()` swaps the package's imports in the code the build bundles for a module that
registers nothing, so production output has no dev controls, and `iterbar check` fails a build that still contains
them. Import it only from your app's own code: a dependency that a server build leaves external (as it does with
packages in `node_modules` by default) and that imports `@iterbar/controls` loads the development registry when the
server runs, and `iterbar check` can't see it. The
[controls README](https://github.com/21nCo/devroll/blob/main/products/iterbar/controls/README.md) covers every kind,
the dev clock, presets and the production rules.

### Run the examples from a Devroll checkout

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
checkout's own command line (`npx iterbar` is for the published package), then start your agent in that folder and paste
the prompt `init` printed:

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
- **`iterbar dev` says `.iterbar/store.lock is held by process <pid>`.** Another daemon already serves the project:
  another `iterbar dev`, or a dev server with the Vite plugin. Use that one, or stop it first. If that process isn't
  Iterbar, an Iterbar process died and its pid was reused: delete the lock file it names.
- **The daemon doesn't start and names a symbolic link in `.iterbar`.** The feedback store must stay inside the project:
  remove the link, or make `.iterbar` a real folder (or a link to a folder inside the project).
- **Claude Code doesn't show the `iterbar` tools.** A server from `.mcp.json` needs your approval once. Run
  `claude mcp get iterbar` in the project (it starts the server it shows, so read the `iterbar` entry in `.mcp.json`
  first): `Pending approval` means start `claude` there and accept it, and
  `Rejected` means a settings file lists `iterbar` in `disabledMcpjsonServers`; remove that entry (the
  [setup guide](https://github.com/21nCo/devroll/blob/main/products/iterbar/skills/iterbar/references/setup.md#checking-and-approving-the-project-server-in-claude-code)
  lists the files).
- **Claude Code refuses the server.** If your organization restricts which MCP servers Claude Code may use,
  ask your administrator to allow `iterbar`.
- **`init` kept an existing skill or server entry.** It keeps one that differs from its own (some older entries it
  wrote itself are updated; [Commands](#commands) has the exact rules); pass `--force` to replace it, or `--dry-run`
  to see what it would change.
  It refuses to write through a linked file or folder it finds, even with `--force` (the CLI's known limits cover
  the exceptions).
- **Codex doesn't see the server.** `init` prints an `[mcp_servers.iterbar]` table instead of editing Codex's config:
  add it to `config.toml` in `$CODEX_HOME` (default `~/.codex`), then start Codex.
- **`iterbar` says its copy of `@iterbar/cli` is incomplete.** Files are missing in the folder the message names, where
  the command keeps what npm fetched. Remove that folder and run the command again.
- **Anything else fails on start.** Check `node -v`: Iterbar needs Node.js 22.13 or newer.

## Commands

```text
iterbar init [--agent <name>] [--scope user|project] [--root <directory>] [--force] [--dry-run]
iterbar dev [--root <directory>] [--agent-chat]
iterbar mcp [--root <directory>]
```

| Command | What it does |
| --- | --- |
| `init` | Sets a project up once: installs the `iterbar` agent skill into the agent's skills folder, registers the MCP server and prints the prompt to paste into the agent. `--agent` is `claude` (default), `codex`, `cursor` or `all`; `--scope user` (default) installs the skill for you, `--scope project` into `.claude/skills` or `.cursor/skills` (Codex's copy always goes in your user folder, `$CODEX_HOME/skills` or `~/.codex/skills`). It keeps an existing skill or server entry that differs unless you pass `--force`, except an entry an earlier `init` wrote in the older `npx -y @iterbar/cli mcp` form, or a pinned `npx -y iterbar@<version> mcp` that this run pins to its own version, which it updates; `--dry-run` prints what would change. Linked files and folders are covered in the CLI's known limits. |
| `dev` | Starts the Iterbar daemon for a project and runs it until interrupted. It listens on a random port of 127.0.0.1 and writes its address and token to `<root>/.iterbar/daemon.json`. |
| `mcp` | Runs the MCP server on stdin and stdout for a coding agent. Its tools read and answer the feedback through the project's daemon (the Vite plugin's, or the one `iterbar dev` runs); until one runs they report `daemon_unavailable`. `list_unacknowledged_feedback` lists what no agent has handled yet, and `acknowledge_feedback` clears a thread that needs no answer. |

The `iterbar` command runs the Iterbar command line at exactly this package's version: the copy installed next to this
package, or else one npm fetches the first time, with your own npm settings, into `~/.local/share/devroll/cli`
(`%LOCALAPPDATA%\devroll\cli` on Windows). When `npx` or another npm command starts it, npm passes the project's settings on
as lower-case `npm_config_*` variables, so those do not count: set a registry of your own in `~/.npmrc` or, except on
Windows, as `NPM_CONFIG_REGISTRY`.

Agent chat is off by default. Starting the project's daemon with `iterbar dev --agent-chat` lets any script in
the page use the agent and answer its approval questions. Start that command before the Vite dev server so the
plugin can connect to it.

Every command takes `--root <directory>` (default: the current directory) and `--help`. `init` writes Claude Code's
server entry in `<root>/.mcp.json` and Cursor's in `<root>/.cursor/mcp.json` (Cursor's adds `--root ${workspaceFolder}`).
The entry runs the project's own `iterbar` command when `<root>/node_modules` has one (`npx -y iterbar mcp`); otherwise,
when the running command line came from the npm registry, that version (`npx -y iterbar@<version> mcp`); otherwise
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

`feedbackEvents` lists a record's events (the item, then the user's replies), `feedbackDelivery` gives each one's
delivery and acknowledgement, and `pendingEventKeys` lists those not acknowledged yet. On a record without delivery
data, the events of a done, resolved or archived item count as acknowledged.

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
- [Dev controls](https://github.com/21nCo/devroll/blob/main/products/iterbar/controls/README.md)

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

All nine Iterbar packages are released together at one version.

| Package | What it is |
| --- | --- |
| `iterbar` | The front door: the `iterbar` command and the contracts as `import "iterbar"` |
| `@iterbar/core` | The contracts that `iterbar` re-exports, with the `@iterbar/core/node` path helpers |
| `@iterbar/cli` | The command line that `npx iterbar` runs: the daemon, the MCP server, `init` and the agent skill |
| `@iterbar/variants` | The browser registry for slots and variants |
| `@iterbar/controls` | The browser registry for dev controls, with the dev clock |
| `@iterbar/bar` | The browser toolbar for variant switching and feedback |
| `@iterbar/vite` | The Vite plugin that mounts the bar and starts the daemon in dev |
| `@iterbar/react` | The React `Variants` component |
| `@iterbar/svelte` | The Svelte `Variants` component |

Source: [21nCo/devroll](https://github.com/21nCo/devroll/tree/main/products/iterbar).
