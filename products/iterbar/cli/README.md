# @iterbar/cli

The Iterbar command line: the local daemon that stores the feedback left in the Iterbar dev bar, the MCP server
that lets a coding agent read and answer it, and `iterbar init`, which sets a project up for an agent. The package
also carries the `iterbar` agent skill.

Run it through Iterbar's front door, the [`iterbar`](https://www.npmjs.com/package/iterbar) package, whose `iterbar`
command runs this CLI at the same version (fetching it on first use), or install it in the project:

```bash
npx iterbar init --agent claude   # or codex, cursor, all: installs the skill and registers the MCP server
npx iterbar mcp                   # the MCP server (what init registers, as "npx -y iterbar mcp")
npx iterbar dev                   # the daemon, when no Iterbar dev-server plugin starts it
npx iterbar check                 # in CI: fails while any Variants slot still has more than one variant, or dev controls reach the build

npm install --save-dev @iterbar/cli   # a project copy: the iterbar command, node_modules/@iterbar/cli/dist/cli.js
```

`npx @iterbar/cli <command>` runs it too. Run `iterbar <command> --help` for each command's options. The Vite plugin
(`@iterbar/vite`) starts the daemon with the dev server and shows the bar. `iterbar`, `@iterbar/core` and this
package are released together at one version.

## Commands

```text
iterbar init [--agent <name>] [--scope user|project] [--root <directory>] [--force] [--dry-run]
iterbar dev [--root <directory>] [--agent-chat]
iterbar mcp [--root <directory>]
iterbar check [--root <directory>] [--config <file>] [--mode <mode>]
iterbar agents [--file <path>]
```

- `init` installs the `iterbar` agent skill into the agent's skills folder, registers the MCP server and prints the
  prompt to paste into the agent. `--agent` is `claude` (default), `codex`, `cursor` or `all`; `--scope user`
  (default) installs the skill for you, `--scope project` into `.claude/skills` or `.cursor/skills` (Codex's copy
  always goes in your user folder, `$CODEX_HOME/skills` or `~/.codex/skills`). Claude Code's server entry goes in
  `<root>/.mcp.json` and Cursor's in `<root>/.cursor/mcp.json` (with `--root ${workspaceFolder}`). The entry runs the
  project's own `iterbar` command when `<root>/node_modules` has one (`npx -y iterbar mcp`), otherwise the version `init`
  ran when it came from the npm registry through npx (`npx -y iterbar@<version> mcp`), otherwise this CLI's file with
  `node`. For Codex it prints an `[mcp_servers.iterbar]` table for `config.toml` in `$CODEX_HOME` (default
  `~/.codex`), which runs the project's `iterbar` file with `node` when the project has one. It
  keeps an existing skill or server entry that differs unless you pass `--force`, except an entry an earlier `init`
  wrote in the older `npx -y @iterbar/cli mcp` form, or a pinned `npx -y iterbar@<version> mcp` that this run pins to
  its own version, which it updates; `--dry-run` prints what would change. Linked files and folders: see the known
  limits below.
- `dev` starts the daemon for a project and runs it until interrupted. It listens on a random port of 127.0.0.1 and
  writes its address and token to `<root>/.iterbar/daemon.json`.
- `mcp` runs the MCP server on stdin and stdout. Its tools (`list_feedback`, `get_feedback`, `get_batch`,
  `wait_for_feedback`, `get_slot_picks`, `list_slots`, `reply`, `set_status`) read and answer the feedback through the
  project's daemon (the Vite plugin's, or the one `iterbar dev` runs), and report `daemon_unavailable` until one runs.
  `list_unacknowledged_feedback` lists the threads with a comment or user reply that no agent has acknowledged, and
  `acknowledge_feedback` acknowledges a thread that needs no reply or status change.
  `announce_update` announces that an update to the preview is coming; it is not stored as feedback, and the bar
  shows it until it is cleared, it expires or the page loads again.
  `list_controls`, `run_control` and `get_control_state` list, run and read the dev controls of the dev page connected
  to the daemon. A run names a control the page declared and passes JSON data to its handler, never code; every run is
  stored with the agent's name in `<root>/.iterbar/control-runs.jsonl` and listed by `list_feedback`.
- `check` builds the app as `vite build` does in `<root>`, through the `@iterbar/vite` installed there (`iterbar()` in
  its Vite config analyses the `Variants` usages; a build whose output shows no Iterbar package or import can pass
  without it), and
  exits with code 1 while any `Variants` slot still has more than one variant, or one whose variants cannot be read
  statically, while a build or bundled worker that the analysis did not read may use `Variants`, or when a build
  fails. See `@iterbar/vite`'s README. It writes the build's usual output.

- `agents` lists the agents the bar's chat can run: Claude Code, Codex and every adapter named in
  `~/.config/devroll/adapters.json`, with the reason for each entry that was skipped.

`--root` defaults to the current directory.

The library entries `@iterbar/cli/store` (the feedback store) and `@iterbar/cli/daemon` (`startDaemon`) are what
`iterbar/store` and `iterbar/daemon` re-export.

**Agent chat** is off by default. Starting the project's daemon with `iterbar dev --agent-chat` lets any script
in the page use the agent and answer its approval questions. Start that command before the Vite dev server so
the plugin can connect to it. With chat enabled, the daemon serves routes under `/iteration` and an event stream
at `/iteration/events`, with the same token, origin and subprotocol checks as its other routes. It starts Claude Code
or Codex in the project's folder through `@devroll/harness`, using the CLI and sign-in on the machine, with up to
three sessions at a time.

- Claude Code gets the project's Iterbar MCP server for the session. Codex reads MCP servers from its own home, so the
  bar's Agents view offers "Register tools" per Codex home; it adds one `iterbar` entry and changes nothing else.
- Iterbar's own tools need no approval, except `wait_for_feedback`, which a chat never needs; in a read-only chat only
  the tools that read are allowed. Everything else the agent asks for goes to the bar as a question. The daemon never
  starts an agent with its permission checks or sandbox turned off.
- Before each turn the daemon records the project's files under `refs/iterbar/checkpoints/` in the project's git
  repository, which is what "Undo last turn" restores. `.iterbar` is left out. A project that is not a git repository
  has no undo.
- Chats are kept in `.iterbar/threads/` and the last choice of agent in `.iterbar/defaults.json`. Agent homes are in
  `~/.config/devroll/agents.json`. Feedback files are unchanged, and a chat about a comment refers to it by id.
- Other agent CLIs run through adapters named in `~/.config/devroll/adapters.json`
  (`{ "adapters": ["a-package-installed-in-that-folder", "/an/absolute/file.mjs"] }`), loaded when the daemon starts.
  An adapter is code that runs inside the daemon with your rights: the file is read only when it, its folder and each
  module belong to you and nobody else can write them, and nothing in a project or a request can add one. See
  "Agents and adapters" in `@devroll/iteration`'s README.
- If the agent service cannot start, the daemon says so and runs without it.

The complete setup guide is the skill's `references/setup.md`: `skills/iterbar/references/setup.md` in this package
(`node_modules/@iterbar/cli/skills/iterbar/references/setup.md` in a project), or
[on GitHub](https://github.com/21nCo/devroll/blob/main/products/iterbar/skills/iterbar/references/setup.md). It covers
npm projects with no global `iterbar` command, registering the MCP server by hand for you or for the whole project,
checking it with `claude mcp get iterbar`, and approving the project's server in Claude Code, `claude -p` included.

## Known limits

- **The store must stay inside the project.** `.iterbar`, and `control-runs.jsonl` in it, may be a symbolic link only
  when it leads inside the project; `.iterbar/feedback` and `.iterbar/tmp` must be real folders. Otherwise the daemon
  doesn't start, and the error names the link to remove. A linked folder of a single feedback item, or its linked
  `attachments` folder, doesn't stop the daemon but is not read.
- **A batch with a deleted comment stays incomplete.** `get_batch` counts the comments a batch was sent with; one the
  user deletes from the inbox afterwards is still counted, so `complete` stays `false`. Agents go ahead with the
  comments present once a minute has passed since the newest one, as the skill tells them.
- **`init` checks for links, but not against a link swapped in while it writes.** It refuses to write through a linked
  folder it finds, and checks again right before replacing a file; a folder replaced by a link in the instant between
  that check and the write is not caught. Node has no file APIs that refuse to follow links at every step.

- **Feedback ids follow the wall clock.** The store gives every item an id from the time it was created, strictly
  increasing while the daemon runs and past every stored item when it starts. If the newest item is deleted and the
  daemon restarts after the system clock has gone back past that item's time, a new item can get the deleted item's
  id. An agent still holding that id would then read the new item.
