# Iterbar changelog

Every Iterbar package (`iterbar`, `@iterbar/core`, `@iterbar/cli`, `@iterbar/variants`, `@iterbar/controls`,
`@iterbar/bar`, `@iterbar/vite`, `@iterbar/react` and `@iterbar/svelte`) is released at one version, so one entry
covers them all.

## Unreleased

The bar can talk to a coding agent on your machine, so a comment no longer needs a second window. It is optional: with
no agent CLI installed the bar works as before, and the new controls say what is missing.

- **Ask agent.** Every thread in the inbox has an "Ask agent" button. It opens a chat in that thread with Claude Code
  or Codex, run by the daemon in the project's folder with the CLI and the sign-in you already have. The agent gets
  the comment, its element, its replies and its screenshot's path with every message. Its steps, its questions before
  a command it may not run on its own, a Stop button and "Undo last turn" all show in the thread.
- **Chat.** A new toolbar button opens a chat that belongs to no comment, with earlier chats and an Agents view.
- **Agent, model and permission.** The button under the message box picks the agent home (one per account, if you
  keep several), the model, and whether the agent can edit or only read. Homes are kept in
  `~/.config/devroll/agents.json`, shared with other devroll tools.
- **One thread, one agent.** "Ask agent" hands the thread to the bar's agent: an agent waiting on the MCP server is
  no longer given it and cannot claim it, and the skill tells that agent to leave it alone. When another agent already
  works on a thread, "Ask agent" is off and says so. The thread goes to In progress while the bar's agent works and
  shows "Agent replied" with its answer as a reply (stored as `needs-info`, as before). What you type to it is not a
  reply in the thread. Turning "Ask agent" off takes the thread back from the bar's agent;
  an agent waiting on the MCP server is not handed it, and hears of it again with your next reply in the thread.
- **Deleting a thread** also deletes its chat with the bar's agent and stops that agent's session; archiving keeps both.
- **Held reloads** also wait for a message you are writing to the bar's agent and for a turn it is running.
- **Daemon.** New routes under `/iteration` and an event stream at `/iteration/events`, behind the same token, origin
  and subprotocol checks as the rest, and `POST /feedback/:feedbackId/bar-agent` for the hand-over. A daemon that runs
  the agent lists `agent` in its features (`daemon.json` and `GET /info`); the bar reads that, so with a daemon that
  has none it asks for nothing and shows no agent controls. A feedback item has an optional `barAgent`. Agent chats are kept in `.iterbar/threads/`; feedback files are unchanged.
  `@iterbar/cli` now depends on `@devroll/harness`, which starts the agent CLIs.

## 0.8.0

The bar now shows whether an agent has seen your comment and is working on it, and agents can list the feedback nobody
has handled yet. Update `@iterbar/vite` and, where you installed it, `@iterbar/cli` together, then restart the dev server
and your agent's MCP server. `npx iterbar init --force` installs the new agent skill; it also replaces a changed copy of
the skill and, for Claude Code and Cursor, an Iterbar server entry you edited. `@iterbar/variants`, `@iterbar/controls`,
`@iterbar/react` and `@iterbar/svelte` only move to 0.8.0 with the others.

### Breaking

- **Four MCP tools are no longer marked read-only.** `list_feedback`, `get_feedback`, `get_batch` and
  `wait_for_feedback` now record that the agent received the feedback. A client that runs only read-only tools without
  asking may ask you to allow them.
- **Reopened feedback is pending again.** Setting a done, resolved or archived item back to open clears the
  acknowledgement of its original comment, so `pendingEventKeys` lists it again.
- **New daemon features.** `DAEMON_FEATURES` in `@iterbar/core` has two new values, `keepDelivery` and `reopenPending`.
  Code that handles every `DaemonFeature` needs a case for them.

### The bar

- **Agent progress.** A comment's pin and its inbox row say Sent, Seen, Working, Needs info or Done. The row and the
  pin's tooltip also say when the comment was sent or first seen, and which agent saw it last. Sent and Seen replace the
  label Open, and Working replaces In progress. With an older daemon that doesn't report this, the old labels stay.
- **Update coming.** When an agent announces an update to the preview, the toolbar shows **Update coming:** with the
  agent's note, also while it is collapsed. The notice goes away when the agent clears it, when it expires or when the
  page loads again.
- **Drafts in several tabs.** A draft you sent or removed in one tab stays gone in the others, and a later change made in
  another tab is kept. When the browser's storage is nearly full, the text of your drafts is stored first.

### Agents, the daemon and the contracts

- **Two new MCP tools.** `list_unacknowledged_feedback` lists every thread with a comment or user reply that no agent has
  acknowledged, with its `pendingKeys`. `acknowledge_feedback` acknowledges a thread that needs no reply or status
  change. Both need a 0.8.0 daemon and fail with `daemon_outdated` on an older one.
- `reply` and `set_status` acknowledge the thread's original comment and the user replies the agent has read. A reply it
  has not read stays pending, also when it sets the thread to done.
- `wait_for_feedback` and an unfiltered `list_feedback` also return `unacknowledged`, the number of pending comments and
  replies in all threads, or `null` when it could not be counted.
- In `@iterbar/core`, a status request can carry `keepDelivery` and an acknowledged event can carry `seenStatus`.
  `GET /info?features=1` also returns the daemon's features.
- Iterbar keeps to the folders of its own account. If a project's `.iterbar` folder belongs to another account, Iterbar
  stops and names the folder. Give each account its own project folder. On macOS and Linux only that account can read the
  feedback in it.

## 0.7.1

A repair of the `iterbar` command. The other packages only move to 0.7.1 with it.

- `iterbar` runs the `@iterbar/cli` installed next to it, or else fetches exactly its own version once, with your own npm
  settings, into `~/.local/share/devroll/cli` (`%LOCALAPPDATA%\devroll\cli` on Windows). It no longer stops when a
  project has a nested copy of the CLI.
- npm hands the project's settings to a command it starts, and those don't count for this fetch. Set a registry of your
  own in `~/.npmrc` or, except on Windows, as `NPM_CONFIG_REGISTRY`.
- `init` still registers `npx -y iterbar@<version> mcp` when the command line came from the npm registry.

## 0.7.0

A comment you are writing, and the drafts in the tray, now survive a page reload. `@iterbar/vite` loads the bar, so
updating the Vite plugin to 0.7.0 brings the bar's changes. If your app uses `@iterbar/controls`, update it to 0.7.0 as
well. `@iterbar/variants`, `@iterbar/react` and `@iterbar/svelte` only move to 0.7.0 with the others.

### Breaking

- **Linked `.iterbar` folders.** The daemon no longer follows these symbolic links (or Windows junctions) out of the
  project. It doesn't start, and names the link to remove, when `.iterbar` or its `control-runs.jsonl` is a link that
  doesn't lead inside the project, or when `.iterbar/feedback` or `.iterbar/tmp` is a link at all. A linked folder of a
  single feedback item, or its linked `attachments` folder, doesn't stop the daemon, but is no longer read. A project
  reached through a link works as before.
- **A new daemon event.** `daemonEventSchema` in `@iterbar/core` has a new type, `update.announced`, whose
  `announcement` can be `null`. Code that handles every `DaemonEvent` type needs a case for it.

### The bar

- **Open comment.** A comment you are writing comes back after a reload in the same tab, with its text, its element and
  its evidence choice, for up to 7 days. A bar inside a frame doesn't keep it.
- **Draft tray.** Saved drafts come back after a reload too, for up to 7 days. They stay in the browser until you send
  them. Tabs on the same project and origin share them: a tab picks up new drafts when it loads, and edits, sends and
  removals of the drafts it has at once.
- **What isn't kept.** A restored comment or draft goes without its screenshot and dev state. Unsaved changes to a draft
  in the tray, replies in a thread and notes on a chosen variant are still lost on a reload.
- **Retry.** A comment whose send was cut short by a reload, or failed on a daemon error, stays in the composer with a
  **Retry** button. Retrying an unchanged comment doesn't file it twice while the same daemon runs and remembers it (its last 1,000 sends).
- **Reloads wait for you.** While a comment is open, a draft waits in the tray or a comment is being sent, a full reload
  that Vite asks for after an edit is held, and the toolbar shows **Update ready, reload**. The page reloads when you
  click it. Hot updates still apply at once. A reload that has already begun, and the one Vite makes after the dev
  server restarts, still happen; an open comment and saved drafts come back afterwards.

### Dev controls

- `getDevControlsRegistry().setState(id, value)` updates a registered select or toggle from the page, without running
  its handler or adding a log entry.
- The dev state sent with a comment lists control runs in the order they started, and gives a time you set as an
  absolute time, so replaying it no longer depends on the date.

### Agents, the daemon and the contracts

- The MCP server has a new tool, `announce_update`, for an agent to announce a coming update to the preview instead of
  replying in a thread. The daemon serves it at `POST /announcement` and `GET /announcement`. The bar doesn't show
  announcements yet.
- The agent skill covers held reloads and announcements. `init` keeps an existing copy of the skill that differs: run it
  again with `--force` to replace it. For Claude Code and Cursor, `--force` also replaces an Iterbar server entry you
  edited. It never writes through linked files or folders, and says what to change yourself.
- `@iterbar/core` and the daemon can record when an agent received and acknowledged each feedback item and user reply
  (`feedbackEvents`, `feedbackDelivery`, `pendingEventKeys`, `POST /delivery/delivered` and
  `POST /delivery/acknowledged`). The MCP server doesn't record this yet. Feedback that Iterbar stored before stays readable.

### `iterbar check`

- A build no longer fails the check because it bundles a package that ships another package's folder in its own nested
  `node_modules` without a `package.json`.

## 0.6.0

The bar's toolbar, its sheets and the Dev sheet have a new layout. The code changes are all in `@iterbar/bar`, and
`@iterbar/vite` loads that bar, so updating the Vite plugin to 0.6.0 brings the new layout too. The other packages move
to 0.6.0 with it and are otherwise the same as 0.5.0. The controls API is unchanged.

- **Toolbar.** The icon-only tools (Comment, Settings and Help) sit together next to the logo, then a divider, then
  the labelled tools (Inbox, Variants and Dev). When the toolbar runs right to left from the logo (usually with the
  logo in the right third of the screen), the order is mirrored.
- **Sheets.** Inbox, Drafts, Dev, Settings and Help open on the side of the screen the bar is on, and move across when
  the bar is dragged past the middle. They still stop above the toolbar when it is under them.
- **Dev sheet.**
  - Sections are split by a hairline, and each group's heading shows how many controls it has.
  - Actions sit in two columns as full-width buttons, and long labels wrap. An action whose last run failed takes the
    whole row while its error shows.
  - When the sheet knows who ran a control, its result sits next to that, such as "Done · Run by you" or the agent's
    name, on one line when there's room. Steps of a preset started from the Dev sheet also say "Run by you".
  - The control that ran most recently is marked "Last run". An input the control refused doesn't move the mark.
  - The clock's Freeze or Run on and Reset buttons sit beside its label, with a dot that shows whether the clock is at
    real time, moved or frozen.
