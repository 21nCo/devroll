# Capture Iterbar product media

Use a fresh devroll checkout on macOS or Linux with the locked workspace dependencies installed. Put these on `PATH`:

- `python3`, Python 3 under that exact name. The capture runs `python3`, so an installation that provides only `python` is not enough.
- `ffmpeg` with the VP9 encoder (`libvpx-vp9`). Check with `ffmpeg -hide_banner -h encoder=libvpx-vp9`: it should begin with `Encoder libvpx-vp9`. The capture runs the same check before it starts.

From the checkout root, build the React example's dependencies and install Playwright's bundled Chromium.

```sh
pnpm --filter '@iterbar/example-vite-react^...' build
pnpm --filter @iterbar/examples-e2e exec playwright install chromium
```

Pass an output directory that does not exist yet; its parent directory must exist.

```sh
pnpm --filter @iterbar/examples-e2e capture:media /absolute/path/to/new-media-directory
```

The command starts a disposable preview of the React example, captures against it and stops it. The preview serves a copy of the example's sources from a new folder in the system's temporary directory, with a fresh Iterbar store, on a free port of 127.0.0.1. The capture answers the comment as a coding agent would, through `iterbar mcp`: it replies and marks the thread Done. Once the capture ends, whether it succeeded, failed or was interrupted with Ctrl+C or SIGTERM, the command waits for the preview's Vite to exit, then removes the copy and its store. It runs one capture of the example at a time and refuses a second while one runs. A capture killed outright (SIGKILL) cannot clean up: its preview's Vite still stops once it notices, but the copy stays in the temporary directory (a folder named `iterbar-media-preview-…`) and the lock file stays in the example's `node_modules`. The next capture names the lock file to remove; remove the copy too. A preview you already run from the example's own folder is left alone: the copy has its own store, port and Vite cache.

The capture uses a fresh Chromium context at 1200 × 750 with the bar's bundled typeface and fixed pauses between steps. It records the React example as it posts a scripted comment, replies and marks the thread Done. The destination receives `composer.jpg`, `comment-to-done.jpg` and `comment-to-done.webm` together after encoding succeeds.

## Capture against a preview you run

To capture against a preview you start yourself, start the React example's Vite dev server in one terminal. The example's daemon uses the store under `products/iterbar/examples/vite-react/.iterbar/`. Use a disposable checkout for each take so the store starts empty.

```sh
pnpm --filter @iterbar/example-vite-react dev --host 127.0.0.1 --port 5173 --strictPort
```

From another terminal at the checkout root, pass that URL before the output directory.

```sh
pnpm --filter @iterbar/examples-e2e capture:media http://127.0.0.1:5173/ /absolute/path/to/new-media-directory
```

This capture replies and marks the thread Done straight through the preview's Iterbar daemon. Stop Vite in the first terminal when you're finished. The preview's store contains the captured thread. Run one capture at a time against the preview.
