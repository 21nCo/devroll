# Iterbar changelog

Every Iterbar package (`iterbar`, `@iterbar/core`, `@iterbar/cli`, `@iterbar/variants`, `@iterbar/controls`,
`@iterbar/bar`, `@iterbar/vite`, `@iterbar/react` and `@iterbar/svelte`) is released at one version, so one entry
covers them all.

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
