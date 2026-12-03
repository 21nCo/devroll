import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// This subprocess owns both Vite and the daemon. The parent waits for it to
// exit before removing the store. A lost parent also closes the IPC channel.
const [root, example, workspace] = process.argv.slice(2);
const require = createRequire(join(example, "package.json"));
let shutdownDeadline;
const { promise: stopping, resolve: stopRequested } = Promise.withResolvers();
const stopEvents = ["message", "disconnect", "SIGINT", "SIGTERM"];
const stop = () => {
  shutdownDeadline ??= setTimeout(() => {
    console.error("Capture Vite server did not shut down within 10 seconds");
    process.exit(1);
  }, 10_000);
  stopRequested();
};
for (const event of stopEvents) process.once(event, stop);
const load = (name) => import(pathToFileURL(require.resolve(name)).href);
const [{ createServer }, { default: react }, { iterbar }] = await Promise.all([
  load("vite"), load("@vitejs/plugin-react"), load("@iterbar/vite"),
]);
const server = await createServer({
  configFile: false,
  root,
  plugins: [react(), iterbar({ projectRoot: root })],
  cacheDir: join(root, ".vite"),
  optimizeDeps: {
    noDiscovery: true,
    include: ["react", "react-dom/client", "react/jsx-dev-runtime"],
    holdUntilCrawlEnd: false,
  },
  server: {
    host: "127.0.0.1",
    preTransformRequests: false,
    fs: {
      allow: [
        root,
        join(workspace, "node_modules"),
        ...["bar", "core", "react", "variants"].map((name) => join(workspace, "products", "iterbar", name, "dist")),
      ],
    },
    watch: null,
  },
});

try {
  await server.listen();
  if (process.connected) {
    process.send({ port: server.httpServer.address().port }, () => {});
  }
  await stopping;
} finally {
  try {
    await server.close();
  } finally {
    for (const event of stopEvents) process.off(event, stop);
    clearTimeout(shutdownDeadline);
    if (process.connected) process.disconnect();
  }
}
