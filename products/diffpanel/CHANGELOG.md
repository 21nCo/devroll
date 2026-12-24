# Changelog

Changes to the Diffpanel packages on npm: `diffpanel`, `@diffpanel/cli` and `@diffpanel/storage`.

## 0.0.6

`diffpanel` 0.0.6, `@diffpanel/cli` 0.0.6 and `@diffpanel/storage` 0.0.3.

### Added

- Archive: an Archive page, Archive and Restore on an item, and an auto-archive setting.
- Appearance: System, Light or Dark, with a switch at the foot of the sidebar. Exports carry both colour schemes.
- Screenshot library: the `add_assets` MCP tool, and read-only image and diff routes.
- Backup: `export_ready` on export and Submit, and backup status over MCP.

### Changed

- Accept the rest and Submit act only on what was confirmed, and are refused if it changed.
- Publishing a review that names a screenshot missing from the library is refused with `asset_missing`.
- A library whose `assets` folders or database are linked outside the Diffpanel home is now refused, so nothing is
  created, deleted, written or served through such a link. Adding images to an `assets` folder linked to another disk
  used to work; a folder moved elsewhere inside the home still does.

### Fixed

- Report cards and wide tables stay inside the export page.
- Each report anchor has its own page id.
- The host's default editor is kept when the first preference read fails.
- Long numbers on a line chart's left axis show in full.
- Report graph lines and arrows are drawn in a colour that is easy to see.
- The report table filter matches the capital letter ẞ.
