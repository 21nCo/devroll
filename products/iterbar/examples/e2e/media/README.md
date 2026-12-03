# Capture Iterbar product media

Use a devroll checkout on macOS or Linux. Install the locked workspace dependencies, build the React example’s dependencies, and install Playwright's bundled Chromium. On Linux CI images, add `--with-deps` to the browser install if the image needs browser system libraries.

```sh
pnpm --filter '@iterbar/example-vite-react^...' build
pnpm --filter @iterbar/examples-e2e exec playwright install chromium
```

From the checkout root, generate a new directory under an existing parent.

```sh
pnpm --filter @iterbar/examples-e2e capture:media /absolute/path/to/new-media-directory
```

The command copies the synthetic React example to an atomically reserved scratch app. Vite serves that copy on loopback with its own source root, cache and Iterbar store. A second capture from the same checkout and temporary directory is refused while the first owns that app. The script uses the real MCP server to answer the comment with a scripted reply and mark it Done.

On success the output directory contains `composer.jpg`, `comment-to-done.jpg` and `comment-to-done.webm`. Choose a new output directory for each run. The command stages the files beside the destination and moves them into place together after Chromium, MCP and Vite finish. On capture failure, SIGINT or SIGTERM, the script removes its scratch app and any staged files.
