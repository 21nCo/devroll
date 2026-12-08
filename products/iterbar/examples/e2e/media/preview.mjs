// A disposable preview of an example app for one media capture: a copy of the
// app's sources in a scratch directory, with a fresh Iterbar store, served by
// the app's own Vite on a free port of 127.0.0.1. One capture at a time per
// app; a preview that is already running from the app's own directory is never
// touched, since the copy has its own store, port and Vite cache.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, cp, link, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const reactExample = fileURLToPath(new URL("../../vite-react", import.meta.url));

const guard = fileURLToPath(new URL("./vite-guard.mjs", import.meta.url));
const startupTimeout = 60_000;
const stopTimeout = 10_000;
// What the copy leaves out: installed packages (linked instead), build output,
// the app's own store and Vite's caches.
const skipped = new Set(["node_modules", "dist", ".iterbar", ".vite"]);

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// The app's capture lock: a file among the app's installed packages (so every
// capture of this checkout finds it, whatever its temporary directory), that
// holds the id of the process capturing it.
export function lockPath(example) {
  return join(example, "node_modules", ".iterbar-media-capture.lock");
}

// Takes the app's capture lock. The lock appears with its process id already
// in it (written to a file of its own, then linked into place), and a second
// capture of the same app is refused while it exists.
async function lock(example) {
  const path = lockPath(example);
  const pending = `${path}.${process.pid}.${randomUUID()}`;
  try {
    await writeFile(pending, String(process.pid), { flag: "wx" });
    for (;;) {
      try {
        await link(pending, path);
        return () => rm(path, { force: true });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      let text;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        // Released meanwhile: try again.
        if (error.code === "ENOENT") continue;
        throw new Error(`Could not read the media capture lock ${path}: ${error.message}`, { cause: error });
      }
      const pid = Number.parseInt(text, 10);
      if (pid > 0 && isRunning(pid)) {
        throw new Error(`Another media capture of ${example} is running (process ${pid}); wait for it to finish`);
      }
      throw new Error(`A media capture of ${example}${pid > 0 ? ` (process ${pid})` : ""} stopped without cleaning up. Remove ${path} and try again`);
    }
  } finally {
    // A pending file left behind holds no lock, so failing to remove it does
    // not undo the lock taken above.
    await rm(pending, { force: true }).catch(() => {});
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Copies the app's sources and links its installed packages, so the copy
// resolves the same Vite, plugins and workspace packages. The config wraps the
// app's own: Vite's cache stays in the copy, and Vite may serve the workspace
// packages the link leads to.
async function copyApp(example, app) {
  await cp(example, app, { recursive: true, filter: (source) => source === example || !skipped.has(basename(source)) });
  await symlink(join(example, "node_modules"), join(app, "node_modules"), "dir");
  // The app's TypeScript options extend the workspace's by a relative path.
  if (await access(join(example, "tsconfig.json")).then(() => true, () => false)) {
    await writeFile(join(app, "tsconfig.json"), `${JSON.stringify({ extends: join(example, "tsconfig.json") })}\n`);
  }
  const config = join(app, "media-preview.config.mjs");
  await writeFile(config, [
    'import { mergeConfig, searchForWorkspaceRoot } from "vite";',
    'import app from "./vite.config.ts";',
    "",
    "export default mergeConfig(app, {",
    `  cacheDir: ${JSON.stringify(join(app, ".vite"))},`,
    `  server: { fs: { allow: [${JSON.stringify(app)}, searchForWorkspaceRoot(${JSON.stringify(example)})] } },`,
    "});",
    "",
  ].join("\n"));
  return config;
}

function viteBin(example) {
  const require = createRequire(join(example, "package.json"));
  return join(dirname(require.resolve("vite/package.json")), "bin", "vite.js");
}

// Starts Vite in the copy and resolves once it serves the app's page. Whatever
// happens, the returned stop() (or a failed start) leaves no process running.
async function startVite(example, app, config, signal) {
  const port = await freePort();
  const url = new URL(`http://127.0.0.1:${port}/`);
  let output = "";
  // Vite runs under a guard that stops it once its stdin, held open here, closes.
  const child = spawn(process.execPath, [
    guard, viteBin(example), "--config", config, "--configLoader", "runner",
    "--host", "127.0.0.1", "--port", String(port), "--strictPort", "--clearScreen", "false",
  ], { cwd: app, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" }, stdio: ["pipe", "pipe", "pipe"] });
  // A child that could not start reports an error, may never close and may
  // have no output streams.
  const exited = new Promise((resolve) => {
    child.once("close", (code, name) => resolve(code ?? name));
    child.once("error", (error) => resolve(`an error (${error.message})`));
  });
  const collect = (chunk) => { output = (output + chunk).slice(-20_000); };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  let exit;
  void exited.then((code) => { exit = code; });
  const stop = async () => {
    if (exit === undefined) {
      // Ctrl+C: Vite closes the server and the plugin shuts its daemon down.
      child.kill("SIGINT");
      const done = new AbortController();
      await Promise.race([exited, wait(stopTimeout, undefined, { signal: done.signal }).catch(() => {})]);
      done.abort();
      if (exit === undefined) child.kill("SIGKILL");
    }
    await exited;
  };
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(startupTimeout)]);
    for (;;) {
      signal.throwIfAborted();
      if (exit !== undefined) throw new Error(`The preview's Vite exited with ${exit} before serving ${url.href}:\n${output.trim()}`);
      if (deadline.aborted) throw new Error(`The preview did not serve ${url.href} within ${startupTimeout / 1000} seconds:\n${output.trim()}`);
      // Vite prints its URL once it listens on the port, so no other server
      // that took the port meanwhile can answer for it.
      if (output.includes(url.href)) {
        try {
          const response = await fetch(url, { signal: AbortSignal.any([deadline, AbortSignal.timeout(5_000)]) });
          await response.body?.cancel();
          if (response.ok) break;
        } catch {
          // Not serving yet.
        }
      }
      await Promise.race([exited, wait(200)]);
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { url, pid: child.pid, stop };
}

// Runs run({ url, root, pid }) against a new preview of `example`, then stops
// the preview, waits for its process to exit and removes the copy and its store.
// `scratch` is where the copy is made (the temporary directory by default).
export async function withPreview(signal, run, { example = reactExample, scratch = tmpdir(), log = (line) => console.error(line) } = {}) {
  signal.throwIfAborted();
  const source = await realpath(example);
  // The copy runs the app's installed Vite, and the lock is kept beside it.
  await access(join(source, "node_modules")).catch(() => {
    throw new Error(`${source} has no node_modules: install the workspace's dependencies first`);
  });
  const unlock = await lock(source);
  try {
    const directory = await realpath(await mkdtemp(join(scratch, "iterbar-media-preview-")));
    try {
      const root = join(directory, "app");
      const config = await copyApp(source, root);
      const preview = await startVite(source, root, config, signal);
      try {
        log(`Started a disposable preview at ${preview.url.href} (process ${preview.pid}) in ${root}`);
        return await run({ url: preview.url, root, pid: preview.pid });
      } finally {
        await preview.stop();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  } finally {
    await unlock();
  }
}
