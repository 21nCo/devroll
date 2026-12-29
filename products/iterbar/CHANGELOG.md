# Iterbar changelog

Every Iterbar package (`iterbar`, `@iterbar/core`, `@iterbar/cli`, `@iterbar/variants`, `@iterbar/controls`,
`@iterbar/bar`, `@iterbar/vite`, `@iterbar/react` and `@iterbar/svelte`) is released at one version, so one entry
covers them all.

## Unreleased

- Iterbar's feedback store belongs to one account, and Iterbar shows a clear error when another account tries to open it.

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
