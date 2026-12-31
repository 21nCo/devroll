# Changelog

Changes to the Diffpanel packages on npm: `diffpanel`, `@diffpanel/cli`, `@diffpanel/storage` and `@diffpanel/git`.

## 0.0.11

`diffpanel` 0.0.11 and `@diffpanel/cli` 0.0.11. `@diffpanel/storage` stays at 0.0.4 and `@diffpanel/git` at 0.0.3. After
updating, run `npx diffpanel serve --stop` and start `serve` again. Your saved reviews stay.

Devroll's shared proxy keeps running if it already runs. On macOS and Linux, `npx devroll@latest dev proxy restart`
changes it to the new way of taking its settings, with the same addresses. If no program uses it at that moment, it stays
stopped until the next one starts. Stop programs that still use Devroll 0.1.x or DevFn first, and update them.

### Changed

- **Works beside Devroll 0.2.0.** Diffpanel now includes `@devroll/dev` 0.2.0, whose shared proxy takes its settings
  through a socket file on macOS and Linux. Diffpanel 0.0.10 cannot use such a proxy and then shows an address with a
  port instead of `https://diffpanel.localhost`.

## 0.0.10

`diffpanel` 0.0.10 and `@diffpanel/cli` 0.0.10. `@diffpanel/storage` stays at 0.0.4 and `@diffpanel/git` at 0.0.3. After
updating, run `npx diffpanel serve --stop` and start `serve` again.

### Breaking

- **The review app opens from your own account.** After each start, the first link you open shows a page with a button
  that opens the app in your default browser. From then on links open directly. Posted links keep their address.
- **The review app has a port of its own.** It is new each time `serve` starts. The port that `serve` prints only sends
  links on. A program that calls the daemon reads its port and token from `daemon.json` in the library folder.

### Added

- **`diffpanel open [link]`** opens the review app, or the page of a posted link. `--print` prints the path of the
  private file that opens it, for another browser or profile. `--address` prints an address that works once, for a
  browser that cannot read that file.
- An open page says when Diffpanel has stopped or started again, and has a button to open it again.
- The READMEs say what to know on a computer that several people use.

### Changed

- The screenshot mode and the open or closed roadmap are kept when Diffpanel starts again.

### Fixed

- Closing the preview of an export, or leaving the page, stops the work on its screenshots. A download that has started
  goes on.

## 0.0.9

`diffpanel` 0.0.9, `@diffpanel/cli` 0.0.9, `@diffpanel/storage` 0.0.4 and `@diffpanel/git` 0.0.3. After updating, run
`npx diffpanel serve --stop` and start `serve` again.

### Breaking

- **`diffpanel serve` prints another address.** It is normally `https://diffpanel.localhost` instead of
  `http://127.0.0.1:<port>`. In a terminal, `serve` also opens that address in your browser, and asks once before it sets
  up your computer for it. A script that reads the printed address must accept both. Links in MCP results stay on
  `http://127.0.0.1:<port>`.
- **An export can be a ZIP file.** When its images are over 25 MB, an export is a `.zip` that holds `review.html` and
  `assets/`, with its source in `.zip.json`. `paths.html` of an `export_ready` event then names the ZIP file, and an HTML
  download from the daemon returns it.
- **Git comes from outside the project.** Diffpanel and `@diffpanel/git` use the first Git on `PATH` that is not in the
  reviewed project, the folder you started in or a `node_modules` folder. Started from `/` or the root of a Windows
  drive, they find none. The error says how to install Git and add it to `PATH`.

### Added

- **A name for the review app.** `https://diffpanel.localhost` is served by the local proxy that comes with Diffpanel.
  When the name cannot be used, `serve` prints the address it uses instead and says why. If `DIFFPANEL_HOME` points to a
  different folder from the standard one, the library stays on `http://127.0.0.1:<port>`. `npx devroll dev setup` does the setup later.
- **Screenshots in reviews.** Decisions and reports show their screenshots with modes to compare before and after. A
  click opens a picture at full size, and **Actual size** shows it pixel for pixel. In a decision, each viewport has a
  tab that says whether it changed.
- **Screenshots in exports.** An exported review carries its screenshots and the same viewer, and works offline. The
  pictures keep their orientation and colours, and one that cannot be read says so.
- `diffpanel export --json` prints the paths, the form (`file` or `bundle`), the number of screenshots and the size of
  the images.
- The MCP tool `publish_review` takes an optional `devrollVerdict`, the result of a Devroll review, and adds it to the
  review as a report. A decision in the review must cite the same repository and full commit.
- An `export_ready` event has `screenshots`, the number of screenshots in the export. The backup skill handles ZIP
  exports and puts that number in its summary.
- `@diffpanel/storage` exports `decodeImage` and `readImageMetadata`, and `@diffpanel/git` exports `hostProgram` and
  `runHostProgram`.

### Changed

- Diffpanel keeps to the folders of its own account. If its data folder belongs to another account, it stops and names
  the folder. Give each account its own folder, or set `DIFFPANEL_HOME` to a folder you own. On macOS and Linux only
  that account can read its `blobs` and `runs` folders, which hold the captured code. A linked folder keeps its own
  permissions.
- A ZIP export never replaces an earlier file. Each one and its source get a number of their own.
- When Git is missing, saving a folder in Settings keeps the repositories found before and shows a warning.

### Fixed

- The HTML and JSON files of one export always belong together, also when two exports run at once or a write fails. Both
  downloads of an open Export sheet come from the same export.
- Downloads of a report with a very long ID work.
- When one screenshot of a pair is missing, the other stays visible. The viewer keeps its picture and mode when a review
  refreshes.
- In a decision, a screenshot card with one viewport shows its state too, and a comparison that is unavailable is marked
  as such. One that failed is tried again when its tab opens, and comparing large screenshots no longer holds up the
  rest of the review app.
- Reports in a series name that series in the review header and above the report title.
- Long labels on decision buttons wrap inside the button, and the request for a comment goes away once a review is
  submitted.
- A table that a new revision replaces starts without the old filter and sorting.
- The keyboard focus stays on a review that moves to another section of the sidebar, and a link to a place in a report is
  no longer hidden under a tall top bar.
- Capturing a review no longer waits when a pipe stands in a file's place, and tries again when a file is replaced while
  it is read.
- `serve` keeps running when it cannot open a browser, and reports the first error when it fails to stop.
- You can stop `npx diffpanel` while it checks a newly fetched copy. If that check fails, the message gives the reason and
  an install command that also builds the database module.

## 0.0.8

`diffpanel` 0.0.8 and `@diffpanel/cli` 0.0.8, a repair of the `diffpanel` command. `@diffpanel/storage` stays at 0.0.3.

- `diffpanel` runs the `@diffpanel/cli` installed next to it, or else fetches exactly its own version once, with your own
  npm settings, into `~/.local/share/devroll/cli` (`%LOCALAPPDATA%\devroll\cli` on Windows).
- That fetch runs the install script of `better-sqlite3`, the database module, and of no other package, also when your npm
  settings switch install scripts off. A copy whose database module cannot load is not kept.
- npm hands the project's settings to a command it starts, and those don't count for this fetch. Set a registry of your
  own in `~/.npmrc` or, except on Windows, as `NPM_CONFIG_REGISTRY`.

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
