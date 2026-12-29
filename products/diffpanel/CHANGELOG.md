# Changelog

Changes to the Diffpanel packages on npm: `diffpanel`, `@diffpanel/cli` and `@diffpanel/storage`.

## Unreleased

- Diffpanel's storage folders belong to one account, and Diffpanel shows a clear error when another account tries to open them.

## 0.0.7

`diffpanel` 0.0.7 and `@diffpanel/cli` 0.0.7. `@diffpanel/storage` stays at 0.0.3.

### Added

- A Reports filter in the item list of a review that has reports. The filter buttons now sit above both reports and
  decisions, and Open, Decided and Stale show only decisions.
- Above the report cards of a review, a summary line and a Collapse button. Each card also shows how many decisions its
  report still leaves open.
- `GET /api/assets/diff.json` also returns the stored size of each of the two images (`beforeSize` and `afterSize`).
- A saved file of one report now holds, in its JSON, the title, summary and recommendation of each decision the page shows.
- `diffpanel` exports `reportLinks`, which lists the links in a report, inline links included. It leaves out the
  addresses of its evidence.

### Changed

- A review that bundles several reports opens on its main report. A link to an item or a place in a report still opens that.
- Report rows say "Partial run" and "N to look at", a report on its own is labelled "Standalone report", and a list of
  issues that all link to GitHub is headed "GitHub issues".
- Line charts show only the labels that fit and scroll instead of shrinking until they cannot be read. When a line
  or stacked chart has more series than automatic colours, the series that repeat a colour get their own dash or fill
  pattern, in the legend too. Stacked charts make room for long labels, and graph lines that lead back go around the boxes.

### Fixed

- Code excerpts from a patch email that keep only its Subject line show the right rows and the right counts of added and
  removed lines.
- Charts with extremely large values no longer lose lines or bars. A stacked total smaller than one trillionth of its
  largest part reads 0.
- A timeline window that runs past midnight marks a run outside it at the nearer end.
- While a newer revision loads, the keyboard focus stays where you were or goes to the notice about it.
- When the review list cannot be loaded, the sidebar says so instead of saying that nothing is waiting.
- If you go back to an older Diffpanel version while a review from this version is open in a tab, Accept the rest and Submit
  in that tab are refused, and nothing is saved.
- Ctrl-click or Command-click on a table row that has a link opens it in a new tab.
- Links and sorting in a saved report file work for IDs and texts with unusual control characters, and the file includes
  the bold font.
- The space before "Marked read." at the foot of a report is back.

## 0.0.6

`diffpanel` 0.0.6, `@diffpanel/cli` 0.0.6 and `@diffpanel/storage` 0.0.3.

### Added

- Archive: an Archive page, Archive and Restore on a whole review, and a Settings choice for automatic archiving. 0.0.5
  already archived a finished review after 30 days (submitted, if it asks for decisions, and every report in it read;
  never one with no items) and hid it from the lists. Those reviews are now on the Archive page, and Settings changes the age to 14 or 90 days,
  or Never.
- Appearance: System, Light or Dark, with a switch at the foot of the sidebar. Exports carry both colour schemes.
- Screenshot library: the `add_assets` MCP tool, and routes that serve a stored image or the difference between two
  (computed on the first request, then kept).
- Backup: an `export_ready` event when an export writes its files, which Submit does for a review that holds a report,
  and backup status over MCP (`backup_status`).

### Changed

- Accept the rest and Submit act only on what was confirmed, and are refused if it changed.
- Publishing a review that names a screenshot missing from the library is refused, and the error gives the JSON path of each
  missing screenshot (with the code `asset_missing` over MCP).
- A library whose `assets` folders or database are linked outside the Diffpanel home is now refused, so nothing is
  created, deleted, written or served through such a link. Adding images to an `assets` folder linked to another disk
  used to work; a folder moved elsewhere inside the home still does.

### Fixed

- Report cards and wide tables stay inside the export page.
- Each report anchor has its own page id.
- The host's default editor is kept when the first preference read fails.
- A line chart makes more room for long numbers on its left axis.
- Report graph lines and arrows are drawn in a colour that is easy to see.
- The report table filter matches the capital letter ẞ.
