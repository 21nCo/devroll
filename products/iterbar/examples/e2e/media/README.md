# Capture Iterbar product media

Use a fresh devroll checkout on macOS or Linux with the locked workspace dependencies installed. From its root, build the React example's dependencies and install Playwright's bundled Chromium.

```sh
pnpm --filter '@iterbar/example-vite-react^...' build
pnpm --filter @iterbar/examples-e2e exec playwright install chromium
```

Start the React example's Vite dev server in one terminal. The example's daemon uses the store under `products/iterbar/examples/vite-react/.iterbar/`. Use a disposable checkout for each take so the store starts empty.

```sh
pnpm --filter @iterbar/example-vite-react dev --host 127.0.0.1 --port 5173 --strictPort
```

From another terminal at the checkout root, pass that URL and an output directory that does not exist yet. Its parent directory must exist.

```sh
pnpm --filter @iterbar/examples-e2e capture:media http://127.0.0.1:5173/ /absolute/path/to/new-media-directory
```

The capture uses a fresh Chromium context at 1200 × 750 with the bar's bundled typeface and fixed pauses between steps. It posts a scripted comment on the React example, replies through the preview's Iterbar daemon and marks the thread Done. The destination receives `composer.jpg`, `comment-to-done.jpg` and `comment-to-done.webm` together after recording succeeds.

Stop Vite in the first terminal when you're finished. The preview's store contains the captured thread. Run one capture at a time against the disposable preview.
