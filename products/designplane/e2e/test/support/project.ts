import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const EXAMPLES = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples");
/** What a dev server leaves in an example: none of it belongs to a fresh project. */
const NOT_COPIED = new Set(["node_modules", "dist", ".designplane", ".iterbar", ".turbo"]);
const CANVAS_LINE = /Designplane canvas: (file:\/\/\S+\/open\.html)/;
const FRAME_FILE = /^(.+)\.frame\.[a-z]+$/;
const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 15_000;

export type ExampleName = "svelte" | "react";

export interface RunningServer {
  /** Origin of the dev server, where the frames' pages are. */
  readonly devOrigin: string;
  /** Origin of the daemon, where the canvas is. */
  readonly canvasOrigin: string;
  /** The address the dev server prints, which opens the canvas. */
  readonly openUrl: string;
  stop(): Promise<void>;
}

export interface ProjectCopy {
  /** The copy's root. */
  readonly root: string;
  /** The home its dev server and daemon see. */
  readonly home: string;
  /** The frames directory of the copy. */
  readonly framesDirectory: string;
  start(): Promise<RunningServer>;
  /** Stops a server that still runs and deletes the copy. */
  remove(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((done, failed) => {
    const server = createServer();
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? done(address.port) : failed(new Error("No free port"))));
    });
  });
}

/**
 * The copy's own `node_modules`: a link to each package the example has installed. The dev server then resolves
 * everything as the example does, and keeps its dependency cache (`node_modules/.vite`) in the copy.
 */
async function linkDependencies(example: string, copy: string): Promise<void> {
  const from = join(example, "node_modules");
  const to = join(copy, "node_modules");
  await mkdir(to);
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    if (!entry.name.startsWith("@")) {
      await symlink(join(from, entry.name), join(to, entry.name));
      continue;
    }
    await mkdir(join(to, entry.name));
    for (const scoped of await readdir(join(from, entry.name))) {
      await symlink(join(from, entry.name, scoped), join(to, entry.name, scoped));
    }
  }
}

function waitForExit(child: ChildProcess): Promise<void> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) done();
    else child.once("exit", () => done());
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const killer = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
  await waitForExit(child);
  clearTimeout(killer);
}

/**
 * Copies an example beside the examples, so the committed one is never touched and its own dev server, if one
 * runs, keeps its daemon: a project has one daemon, and a copy without `.designplane/` gets a new one. Only the
 * frames named in `frames` are copied, so a frame someone is drafting in the example is not part of the tests.
 */
export async function copyExample(name: ExampleName, frames: readonly string[]): Promise<ProjectCopy> {
  const example = join(EXAMPLES, name);
  const root = join(EXAMPLES, `.tmp-e2e-${name}`);
  // The home the dev server's process sees: the agent homes file is read from it, never from the real one.
  const home = await mkdtemp(join(tmpdir(), "designplane-e2e-home-"));
  let child: ChildProcess | null = null;
  // A restarted dev server keeps its address, as one started again by hand on its configured port does.
  let port: number | null = null;

  try {
    await rm(root, { recursive: true, force: true });
    await cp(example, root, {
      recursive: true,
      filter: (source) => {
        if (relative(example, source).split(sep).some((part) => NOT_COPIED.has(part))) return false;
        const frame = FRAME_FILE.exec(basename(source));
        return frame === null || frames.includes(frame[1]!);
      },
    });
    const config = join(root, "designplane.config.json");
    await writeFile(config, JSON.stringify({ ...JSON.parse(await readFile(config, "utf8")) as object, agentChat: true }));
    await linkDependencies(example, root);
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    throw error;
  }

  return {
    root,
    home,
    framesDirectory: join(root, "src", "design"),
    async start() {
      if (child) throw new Error(`The ${basename(root)} dev server is already running`);
      port ??= await freePort();
      const started = spawn(process.execPath, [join(root, "node_modules", "vite", "bin", "vite.js"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"], {
        cwd: root,
        // The list of projects stays in this home too, whatever the caller has set.
        env: { ...process.env, HOME: home, DESIGNPLANE_PROJECTS_FILE: undefined, FORCE_COLOR: "0", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = started;
      let output = "";
      const openUrl = await new Promise<string>((done, failed) => {
        const fail = (reason: string) => failed(new Error(`${reason}\n${output}`));
        const timer = setTimeout(() => fail("The dev server did not print its canvas address in time"), START_TIMEOUT_MS);
        const read = (chunk: Buffer) => {
          output += chunk.toString("utf8");
          const match = CANVAS_LINE.exec(output);
          if (!match) return;
          clearTimeout(timer);
          done(match[1]!);
        };
        started.stdout.on("data", read);
        started.stderr.on("data", read);
        started.once("exit", (code) => {
          clearTimeout(timer);
          fail(`The dev server stopped with code ${code} before it printed its canvas address`);
        });
      }).catch(async (error: unknown) => {
        await stopChild(started);
        child = null;
        throw error;
      });
      return {
        devOrigin: `http://127.0.0.1:${port}`,
        canvasOrigin: /http:\/\/127\.0\.0\.1:\d+/.exec(await readFile(fileURLToPath(openUrl), "utf8"))![0],
        openUrl,
        async stop() {
          await stopChild(started);
          if (child === started) child = null;
        },
      };
    },
    async remove() {
      if (child) await stopChild(child);
      child = null;
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    },
  };
}
