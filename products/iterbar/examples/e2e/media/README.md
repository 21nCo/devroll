# Capture Iterbar product media

Use a devroll checkout on macOS or Linux with Python 3 on `PATH`. Install the locked workspace dependencies, build the React example’s dependencies, and install Playwright's bundled Chromium. On Linux CI images, add `--with-deps` to the browser install if the image needs browser system libraries.

```sh
pnpm --filter '@iterbar/example-vite-react^...' build
pnpm --filter @iterbar/examples-e2e exec playwright install chromium
```

From the checkout root, generate a new directory under an existing parent.

```sh
pnpm --filter @iterbar/examples-e2e capture:media /absolute/path/to/new-media-directory
```

The command takes an exclusive lock on the example directory and copies it to a unique scratch app. Vite serves that copy on loopback with its own source root, cache and Iterbar store. A second capture of the same example is refused while the first holds the lock. The OS releases the lock if the capture process exits unexpectedly, and subsequent captures use fresh scratch directories. The script uses the real MCP server to answer the comment with a scripted reply and mark it Done.

On success the output directory contains `composer.jpg`, `comment-to-done.jpg` and `comment-to-done.webm`. Choose a new output directory for each run. The command stages the files beside the destination and moves them into place together after Chromium, MCP and Vite finish. On capture failure, SIGHUP, SIGINT or SIGTERM, the script removes its scratch app and any staged files.
