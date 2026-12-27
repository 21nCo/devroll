# Iterbar changelog

Every Iterbar package (`iterbar`, `@iterbar/core`, `@iterbar/cli`, `@iterbar/variants`, `@iterbar/controls`,
`@iterbar/bar`, `@iterbar/vite`, `@iterbar/react` and `@iterbar/svelte`) is released at one version, so one entry
covers them all.

## 0.7.0

What you write in the bar is no longer lost when the page reloads. `@iterbar/vite` loads the bar, so updating the Vite
plugin to 0.7.0 brings these changes. `@iterbar/variants`, `@iterbar/react` and `@iterbar/svelte` only move to 0.7.0
with the others.

### Breaking

- **Linked `.iterbar` folders.** The daemon no longer follows a symbolic link (or a Windows junction) out of the
  project. `.iterbar`, and `control-runs.jsonl` in it, may be a link only when it leads inside the project, and
  `.iterbar/feedback` and `.iterbar/tmp` must be real folders. With any other link the daemon doesn't start, and the
  error names the link to remove. A project reached through a link works as before.

### The bar

- **Open comment.** A comment you are writing comes back after a reload in the same tab, with its text, its element and
  its evidence choice, for up to 7 days. A bar inside a frame doesn't keep it.
- **Draft tray.** Drafts come back after a reload too, for up to 7 days, and tabs on the same project and origin share
  them. They stay in the browser until you send them. A restored draft goes without its screenshot and dev state, and
  says so when its element is no longer on the page.
- **Retry.** A comment whose send was cut short by a reload, or failed on a daemon error, stays in the composer with a
  **Retry** button. Retrying doesn't file it twice.
- **Reloads wait for you.** While a comment is open, a draft waits in the tray or a comment is being sent, a full reload
  from the Vite dev server is held, and the toolbar shows **Update ready, reload**. The page reloads when you click it.
  Hot updates still apply at once. Holding is best effort: a reload that has already begun still happens.

### Dev controls

- `getDevControlsRegistry().setState(id, value)` updates a registered select or toggle from the page, without running
  its handler or adding a log entry.
- The dev state sent with a comment lists control runs in the order they started, with the absolute times you saw, so an
  agent can replay them exactly.

### Agents, the daemon and the contracts

- The MCP server has a new tool, `announce_update`, for an agent to announce a coming update to the preview instead of
  replying in a thread. The bar doesn't show announcements yet.
- The agent skill covers held reloads and announcements. `init` keeps an existing copy of the skill that differs: run it
  again with `--force` to replace it (this also replaces an Iterbar server entry you edited).
- `@iterbar/core` and the daemon can record when an agent received and acknowledged each comment and reply
  (`feedbackEvents`, `feedbackDelivery`, `pendingEventKeys`, `POST /delivery/delivered` and
  `POST /delivery/acknowledged`). The MCP server doesn't record this yet. Stored feedback stays readable.

### `iterbar check`

- A build that bundles files a package ships in its own nested `node_modules`, without a `package.json` of their own, no
  longer fails the check.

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
