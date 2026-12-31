import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentAdapter, AgentKind } from "@devroll/harness";
import { startDaemon, type DaemonOptions } from "./daemon/daemon.js";
import type { RunningDesignplaneDaemon } from "./daemon/index.js";
import type { ScreenshotInput, ScreenshotProvider } from "./daemon/screenshots.js";

const cleanups: (() => Promise<unknown>)[] = [];

/** Run in `afterEach`: closes daemons and removes temporary directories, newest first. */
export async function cleanUp(): Promise<void> {
  for (const step of cleanups.splice(0).reverse()) await step().catch(() => undefined);
}

export async function temporaryDirectory(label: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), `designplane-${label}-`)));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Writes files, given by project-relative path, under a new temporary project. */
export async function temporaryProject(files: Readonly<Record<string, string>> = {}): Promise<string> {
  const root = await temporaryDirectory("project");
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

export function gitInit(root: string): void {
  execFileSync("git", ["init", "--quiet"], { cwd: root });
}

/** An agent that is never run: these tests start no turn. */
function idleAdapter(kind: AgentKind): AgentAdapter {
  return {
    kind,
    capabilities: { approvals: false, streamingText: false, sessionMcpServers: kind === "claude-code", presetChangeable: false },
    versionFloor: "0.0.0",
    start: () => {
      throw new Error("No test may start an agent session");
    },
    probe: () => Promise.resolve({ installed: false, version: null, meetsVersionFloor: false, signedIn: null, account: null, error: null }),
  };
}

export interface FakeScreenshots extends ScreenshotProvider {
  readonly calls: ScreenshotInput[];
}

/** Screenshots without a browser: one fixed image per width. */
export function fakeScreenshots(unavailableReason: string | null = null): FakeScreenshots {
  const calls: ScreenshotInput[] = [];
  return {
    calls,
    capture(input) {
      calls.push(input);
      return Promise.resolve(unavailableReason === null
        ? { shots: input.widths.map((width) => ({ width, pngBase64: Buffer.from(`png-${width}`).toString("base64") })), unavailableReason: null }
        : { shots: [], unavailableReason });
    },
    close: () => Promise.resolve(),
  };
}

export const CANVAS_HTML = "<!doctype html><title>Designplane</title><div id=\"canvas\"></div>";

export interface TestDaemon {
  readonly daemon: RunningDesignplaneDaemon;
  readonly projectRoot: string;
  readonly screenshots: FakeScreenshots;
  /** A request with the daemon's token. */
  call(method: "GET" | "POST" | "DELETE", path: string, json?: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
}

/** A real daemon on a loopback port for a temporary project, with idle agents, fake screenshots and a stub canvas. */
export async function startTestDaemon(
  files: Readonly<Record<string, string>> = {},
  overrides: Partial<DaemonOptions> = {},
): Promise<TestDaemon> {
  const projectRoot = await temporaryProject(files);
  const webDirectory = await temporaryDirectory("web");
  await writeFile(join(webDirectory, "index.html"), CANVAS_HTML);
  const screenshots = fakeScreenshots();
  const daemon = await startDaemon({
    projectRoot,
    webDirectory,
    screenshots,
    adapters: { "claude-code": idleAdapter("claude-code"), codex: idleAdapter("codex") },
    // A dev server that answers nothing, at once.
    fetch: () => Promise.reject(new Error("no dev server in tests")),
    projectsFile: join(await temporaryDirectory("projects"), "designplane-projects.json"),
    iteration: {
      homesFile: join(await temporaryDirectory("config"), "agents.json"),
      harness: {
        createAgentSession: ({ adapter, ...options }) => adapter.start(options),
        probeAgent: ({ adapter }) => adapter.probe({}),
      },
    },
    ...overrides,
  });
  cleanups.push(() => daemon.close());
  return {
    daemon,
    projectRoot,
    screenshots,
    async call(method, path, json) {
      const response = await fetch(`${daemon.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${daemon.info.token}`, ...(json === undefined ? {} : { "content-type": "application/json" }) },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      });
      const text = await response.text();
      return { status: response.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
    },
  };
}
