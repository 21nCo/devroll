# @diffpanel/cli

The Diffpanel command line. It captures immutable review snapshots of a Git repository, validates and publishes the
review chapters a coding agent writes for them, and reads and maintains the local review library that Diffpanel's
editor surfaces browse. Diffpanel is part of [Devroll](https://github.com/21nCo/devroll), 21n's developer tools, and
is in preview.

Run it with `npx diffpanel`: the [`diffpanel`](https://www.npmjs.com/package/diffpanel) package's command runs this
package at exactly its own version. Or install it:

```bash
npm install --global @diffpanel/cli
diffpanel doctor
```

Requires Node.js 22.13 or newer.

## Commands

| Command | What it does |
| --- | --- |
| `diffpanel prep [range]` | Capture an immutable review snapshot and print its receipt path |
| `diffpanel validate <review-file> --run <run-id>` | Validate generated chapters without publishing them |
| `diffpanel publish <review-file> --run <run-id>` | Validate and persist generated chapters for a prepared run |
| `diffpanel list` | List generated and prepared review runs |
| `diffpanel show <run-id>` | Read a complete review run |
| `diffpanel title <run-id> [title]` | Set (or, with `--clear`, clear) a review's display name |
| `diffpanel archive <run-id>` / `unarchive <run-id>` | Hide a review from default listings, or restore it |
| `diffpanel content <run-id> <file-id> <before\|after>` | Read immutable file content for an editor diff |
| `diffpanel prune` | Delete expired runs and collect unreferenced blobs |
| `diffpanel serve` | Run the local review daemon and the review web app (`--port`, default 7377 or `DIFFPANEL_PORT`; `--stop` stops it) |
| `diffpanel mcp` | Run the MCP server on stdin and stdout. Tools: `publish_review`, `get_decisions`, `list_reviews`, `mark_working`, `mark_applied`, `reply`, `wait_for_decisions`. It starts `diffpanel serve` when no daemon answers |
| `diffpanel export <review-id> [--report <item-id>] [--out <dir>]` | Write a review, or one of its reports, as a self-contained HTML file and its JSON source (`<review-id>-r<revision>[-<item-id>].html` and `.json`), by default into the `exports` folder of the Diffpanel data directory, and print both paths. A second export of the same revision replaces the files whole. The review app's Export sheet makes the same files |
| `diffpanel doctor` | Print the installation and storage configuration; `--verify` checks saved runs; `--linear` reads one issue with `DIFFPANEL_LINEAR_API_KEY` to show whether the key works (it never prints the key) |

`prep` captures the working tree (`--worktree`), staged changes (`--staged`), a ref range (`main...feature`) or a
whole repository at a ref (`--repo [ref]`); with none of these it picks one automatically. Run
`diffpanel <command> --help` for every option, and `diffpanel --version` for the version.

The library lives in `~/Library/Application Support/Diffpanel` on macOS; set `DIFFPANEL_HOME` to use another folder.

Start `diffpanel serve` and open the localhost URL it prints. The review app lists review requests sent over MCP
and lets you read reports, make decisions and submit them from your browser.

Set a read-only Linear API key in `DIFFPANEL_LINEAR_API_KEY` before `diffpanel serve` so reviews can tell when a Linear issue changed after an item was written. Without it, Linear bases show as not re-checked, never stale.

## License

MIT
