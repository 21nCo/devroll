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
| `diffpanel serve` | Run the local review daemon and the review web app on `https://diffpanel.localhost` (`--port`, default 7377 or `DIFFPANEL_PORT`; `--stop` stops it) |
| `diffpanel open [link]` | Open the review app, or the page of a posted link, in your browser; `--print` prints the path of the private file that opens it |
| `diffpanel mcp` | Run the MCP server on stdin and stdout. Tools: `add_assets`, `publish_review`, `get_decisions`, `list_reviews`, `mark_working`, `mark_applied`, `reply`, `wait_for_decisions`, `backup_status`. `publish_review` takes only the `diffpanel` field of a Devroll review result as `devrollVerdict` and adds it as a report when at least one decision cites the same Git repository and every decision citing that repository uses the verdict's full commit. It starts `diffpanel serve` when no daemon answers |
| `diffpanel export <review-id> [--report <item-id>] [--out <dir>] [--json]` | Write a review, or one of its reports, as a self-contained HTML file and its JSON source (`<review-id>-r<revision>[-<item-id>].html` and `.json`), by default into the `exports` folder of the Diffpanel data directory, and print both paths. When the images of the export are over 25 MB, the export is a `.zip` with `review.html` and `assets/`, plus its `.zip.json` source. `--json` prints the paths, the form (`file` or `bundle`), the number of screenshots in the export and the size of its images. A ZIP export never replaces an earlier file. Every saved ZIP and its source share a number, starting at ` (1)`, and saved ZIPs stay until you delete them. An HTML export replaces its HTML and JSON files whole. The review app's Export sheet can save both forms |
| `diffpanel assets add <file...>` | Store PNG, JPEG or WebP images (at most 10 MB and 8000 px per side) and print each distinct `sha256:` ref once; a file that is refused is named on stderr with the limit it ran into, the other files are still added, and the exit code is 1. `--json` prints `{ added: [{ path, created, asset }], failed: [{ path, error }] }` |
| `diffpanel assets ls` / `assets show <ref>` | List the stored images (oldest first), or show one; `--json` prints the record `{ ref, type, bytes, width, height, createdAt }` |
| `diffpanel assets gc` | Remove stored images that no review names (in any revision of the review library, archived reviews included, or in a review file `diffpanel publish` wrote) and that were last added more than 7 days ago (adding the same image again starts the 7 days again), with their stored diffs; everything else stays. A `gc` that stops part way is finished by the next one. An image added or published while `gc` runs can be removed: publish then fails with `asset_missing` and the image is added again |
| `diffpanel doctor` | Print the installation and storage configuration; `--verify` checks saved runs; `--linear` reads one issue with `DIFFPANEL_LINEAR_API_KEY` to show whether the key works (it never prints the key) |

`prep` captures the working tree (`--worktree`), staged changes (`--staged`), a ref range (`main...feature`) or a
whole repository at a ref (`--repo [ref]`); with none of these it picks one automatically. Run
`diffpanel <command> --help` for every option, and `diffpanel --version` for the version.

The library lives in `~/Library/Application Support/Diffpanel` on macOS; set `DIFFPANEL_HOME` to use another folder.

Start `diffpanel serve`. It prints the review app's address and, in a terminal, opens it in your browser. The review app
lists review requests sent over MCP and lets you read reports, make decisions and submit them.

The address is `https://diffpanel.localhost`, served by the local proxy of
[Devroll](https://www.npmjs.com/package/devroll) (formerly DevFn). Diffpanel includes the proxy. When `serve` uses
Devroll's shared proxy, it prints `https://diffpanel.localhost` if port 443 reaches that proxy, or the address with
the proxy's own HTTPS port otherwise, even if you decline the setup. The first `diffpanel serve` in a terminal lists
the setup this needs on your computer and asks once before doing it. Only the library in the standard folder of your
user account gets this name: with `DIFFPANEL_HOME`, or `XDG_DATA_HOME` on Linux, set to another folder, `serve` skips
the setup and uses `http://127.0.0.1:<port>`. `CONDUCTOR_HOME` also moves the library, like `DIFFPANEL_HOME`, which
wins when both are set, and a library in another folder uses `http://127.0.0.1:<port>`. When the address is a different
one, `serve` says why on stderr:

- `https://diffpanel.localhost:8443` when `serve` uses Diffpanel's fallback proxy and port 443 does not reach it.
  This address needs a usable Caddy binary
  (one on `PATH`, or one that an earlier Devroll setup downloaded); without it, `serve` uses `http://127.0.0.1:<port>`.
  Your browser may warn about the certificate.
- `http://127.0.0.1:<port>` when no usable Caddy binary is present, the proxy cannot run, or another running process holds
  the name.

Run `npx devroll dev setup` to do the setup later. On Linux without the setup, `serve` uses Devroll's proxy when it already
runs, or when its configured ports (`DEVFN_PROXY_ADMIN_PORT`, `DEVFN_PROXY_HTTP_PORT` and `DEVFN_PROXY_HTTPS_PORT`) are
all 1024 or above. Otherwise it starts a separate proxy on port 8443
and stops it again with `serve`, so your Devroll projects keep their own proxy and ports. A `serve` that runs outside a
terminal, such as the one `diffpanel mcp` starts, uses the same addresses but never asks and never opens a browser. Links
in MCP results keep the `http://127.0.0.1:<port>` address.

That address only sends you on: the review app itself runs on another port, which is new each time `serve` starts. After a
start, the first link you open shows a page with a button that opens the app in your default browser; from then on links
open directly. `serve` and `diffpanel open` open the app through `open.html` in the library folder, a file only your
account can read. For another browser or profile, open the path that `diffpanel open --print` prints there. A
browser that cannot read that file, such as one installed as a snap on Linux, opens the address that
`diffpanel open --address` prints; it works once. Programs
that call the daemon read its port and token from `daemon.json` in the same folder. To forward the app over SSH, forward
that port too, and open the printed address.

The daemon also serves the stored images, read-only, to the review app and to callers with its token:
`GET /api/assets/<ref>` returns an image, `GET /api/assets/diff?before=<ref>&after=<ref>` the PNG mask of the pixels that
changed between two stored images, and `GET /api/assets/diff.json` with the same query
`{ beforeRef, afterRef, beforeSize: { width, height }, afterSize: { width, height }, width, height, changedPixels, totalPixels, score, areas: [{ x, y, width, height }] }`
(`beforeSize` and `afterSize` give each image's stored pixel dimensions from its headers, without EXIF orientation or
resolution scaling; `width` and `height` are the diff canvas). An unknown
image is a 404, a malformed ref a 400, and a pair that cannot be compared a 422.

Set a read-only Linear API key in `DIFFPANEL_LINEAR_API_KEY` before `diffpanel serve` so reviews can tell when a Linear issue changed after an item was written. Without it, Linear bases show as not re-checked, never stale.

## On a computer that several people use

This matters only on a computer that several people use with their own accounts.

- The page opens only from your own account on this computer, and each start has a new key.
- After Diffpanel has stopped, another program on the same computer may take its address. Start Diffpanel again before
  you open the page. You then see the review app, or a page with the button "Open Diffpanel" or "Open this review"; a
  page that looks different is not ours. Such a program gets no working key and no saved review.
- Something you send in the very moment of a stop may not arrive at Diffpanel. Send it again after the start.
- A page that is already open stays visible after a stop, with a warning. Close the tab when others use the computer too.
- Old keys stay in the browser's storage and open nothing any more. Clearing the site's data for `127.0.0.1` removes
  them.

## License

MIT
