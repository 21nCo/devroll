# Changelog

Changes to the Diffpanel packages on npm: `diffpanel`, `@diffpanel/cli` and `@diffpanel/storage`.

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
