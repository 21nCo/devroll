import { EventEmitter } from "node:events";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { knownProjectSchema, projectsListSchema, type KnownProject } from "@designplane/core";
import { readDaemonInfo, readProjectsRegistry, registerProject, type DesignplaneDaemonInfo } from "@designplane/core/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanUp, startTestDaemon, temporaryDirectory, temporaryProject } from "../test-support.js";
import { START_LOG_FILE, StartedProjects, startProjectProcess, type ProjectProcess } from "./projects.js";

const started: number[] = [];

afterEach(async () => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  await cleanUp();
});

const PROJECT = { "package.json": JSON.stringify({ name: "sample-shop" }), "src/design/landing/hero.frame.svelte": "<h1>Hero</h1>\n" };

/**
 * A stand-in for this package's command-line file: `dev --project <root>` listens on a loopback port and writes the
 * project's daemon.json, as a started daemon does. With FAIL in the project it exits with code 3 instead. Asked to
 * shut down with its token it notes that in the project and exits, unless the project has DEAF in it.
 */
const FAKE_CLI = `
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
const [command, flag, root] = process.argv.slice(2);
if (command !== "dev" || flag !== "--project" || existsSync(join(root, "FAIL"))) {
  console.error("the fake command line refuses");
  process.exit(3);
}
writeFileSync(join(root, "environment.json"), JSON.stringify({ projects: process.env.DESIGNPLANE_PROJECTS_FILE ?? null, agents: process.env.DESIGNPLANE_AGENTS_FILE ?? null, leaked: process.env.DESIGNPLANE_TEST_SECRET ?? null, cwd: process.cwd() }));
const server = createServer((request, response) => {
  const asked = request.method === "POST" && request.url === "/shutdown" && request.headers.authorization === "Bearer fake-daemon-token";
  response.writeHead(asked ? 202 : 401).end();
  if (!asked || existsSync(join(root, "DEAF"))) return;
  writeFileSync(join(root, "shutdown-asked"), "");
  process.exit(0);
}).listen(0, "127.0.0.1", () => {
  mkdirSync(join(root, ".designplane"), { recursive: true });
  writeFileSync(join(root, ".designplane", "daemon.json"), JSON.stringify({
    host: "127.0.0.1", port: server.address().port, token: "fake-daemon-token", pid: process.pid, startedAt: new Date().toISOString(), projectRoot: root, devServerOrigin: null, version: "0.0.0",
  }));
});
`;

async function fakeCli(): Promise<string> {
  const file = join(await temporaryDirectory("cli"), "cli.mjs");
  await writeFile(file, FAKE_CLI);
  return file;
}

async function remember(root: string): Promise<void> {
  const info = await readDaemonInfo(root);
  if (info) started.push(info.pid);
}

const projectsOf = (body: Record<string, unknown>): KnownProject[] => projectsListSchema.parse(body).projects;

describe("the projects home routes", () => {
  it("registers the daemon's project and lists it as the current, running one", async () => {
    const test = await startTestDaemon(PROJECT);
    const { status, body } = await test.call("GET", "/projects");
    expect(status).toBe(200);
    expect(projectsOf(body)).toMatchObject([
      { root: test.projectRoot, name: "sample-shop", running: true, current: true, canvasUrl: `${test.daemon.url}/`, frames: 1, screens: 1 },
    ]);
    expect(JSON.stringify(body)).not.toContain(test.daemon.info.token);
  });

  it("needs the daemon's token like every other route", async () => {
    const test = await startTestDaemon(PROJECT);
    expect((await fetch(`${test.daemon.url}/projects`)).status).toBe(401);
    const refused = await fetch(`${test.daemon.url}/projects/forget`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ root: test.projectRoot }) });
    expect(refused.status).toBe(401);
  });

  it("lists another project's daemon with its own canvas address, and forgets a project without touching its folder", async () => {
    const projectsFile = join(await temporaryDirectory("shared"), "designplane-projects.json");
    const shop = await startTestDaemon(PROJECT, { projectsFile });
    const blog = await startTestDaemon({ "package.json": JSON.stringify({ name: "blog" }) }, { projectsFile });
    const stopped = await temporaryProject({ "package.json": JSON.stringify({ name: "old-site" }) });
    await registerProject({ root: stopped, name: "old-site", now: new Date("2020-01-01T00:00:00Z") }, projectsFile);

    const listed = projectsOf((await shop.call("GET", "/projects")).body);
    expect(listed.map(({ name, running, current, canvasUrl }) => ({ name, running, current, canvasUrl }))).toEqual([
      { name: "sample-shop", running: true, current: true, canvasUrl: `${shop.daemon.url}/` },
      { name: "blog", running: true, current: false, canvasUrl: `${blog.daemon.url}/` },
      { name: "old-site", running: false, current: false, canvasUrl: null },
    ]);
    expect(JSON.stringify(listed)).not.toContain(blog.daemon.info.token);

    expect(await shop.call("POST", "/projects/forget", { root: stopped })).toMatchObject({ status: 200, body: { forgotten: true } });
    expect(await shop.call("POST", "/projects/forget", { root: stopped })).toMatchObject({ status: 200, body: { forgotten: false } });
    expect((await stat(join(stopped, "package.json"))).isFile()).toBe(true);
    expect((await readProjectsRegistry(projectsFile)).map(({ name }) => name).sort()).toEqual(["blog", "sample-shop"]);

    expect(await shop.call("POST", "/projects/forget", { root: shop.projectRoot })).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await shop.call("POST", "/projects/forget", { path: stopped })).toMatchObject({ status: 400 });

    // A daemon that stopped is listed as stopped.
    await blog.daemon.close();
    expect(projectsOf((await shop.call("GET", "/projects")).body).find(({ name }) => name === "blog")).toMatchObject({ running: false, canvasUrl: null });
  });

  it("gives an address that opens another running project, and none for one that is stopped or not listed", async () => {
    const projectsFile = join(await temporaryDirectory("shared"), "designplane-projects.json");
    const shop = await startTestDaemon(PROJECT, { projectsFile });
    const blog = await startTestDaemon({ "package.json": JSON.stringify({ name: "blog" }) }, { projectsFile });
    const { status, body } = await shop.call("POST", "/projects/open", { root: blog.projectRoot });
    expect(status).toBe(200);
    const [page, code] = String(body.url).split("#open=");
    expect(page).toBe(`${blog.daemon.url}/`);
    const trade = () => fetch(`${blog.daemon.url}/open`, { method: "POST", headers: { origin: blog.daemon.url, "sec-fetch-site": "same-origin", authorization: `Bearer ${code}` } });
    expect(await (await trade()).json()).toEqual({ key: blog.daemon.info.token });
    expect((await trade()).status).toBe(401);

    await blog.daemon.close();
    expect(await shop.call("POST", "/projects/open", { root: blog.projectRoot })).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect((await shop.call("POST", "/projects/open", { root: await temporaryProject({}) })).status).toBe(404);
  });

  it("starts a listed project with this package's own command line and answers once its daemon is up", async () => {
    const projectsFile = join(await temporaryDirectory("shared"), "designplane-projects.json");
    const test = await startTestDaemon(PROJECT, { projectsFile, cliFile: await fakeCli() });
    const other = await temporaryProject({ "package.json": JSON.stringify({ name: "other" }) });
    await registerProject({ root: other, name: "other" }, projectsFile);

    process.env.DESIGNPLANE_TEST_SECRET = "must-not-pass";
    process.env.DESIGNPLANE_AGENTS_FILE = "/preview/agents.json";
    const [first, second] = await Promise.all([
      test.call("POST", "/projects/start", { root: other }),
      test.call("POST", "/projects/start", { root: other }),
    ]).finally(() => { delete process.env.DESIGNPLANE_TEST_SECRET; delete process.env.DESIGNPLANE_AGENTS_FILE; });
    await remember(other);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const project = knownProjectSchema.parse(first.body.project);
    const info = await readDaemonInfo(other);
    expect(project).toMatchObject({ root: other, running: true, canvasUrl: `http://127.0.0.1:${info?.port}/` });
    expect(second.body.project).toEqual(first.body.project);
    expect(JSON.stringify(first.body)).not.toContain("fake-daemon-token");
    // One process answered both requests, with the registry it must write to, the logins it must offer and nothing else of this process.
    expect(JSON.parse(await readFile(join(other, "environment.json"), "utf8"))).toEqual({ projects: projectsFile, agents: "/preview/agents.json", leaked: null, cwd: other });

    // Starting what already runs changes nothing.
    expect((await test.call("POST", "/projects/start", { root: other })).body.project).toEqual(first.body.project);
  });

  it("refuses a folder that is not in the list, and reports a start that fails", async () => {
    const projectsFile = join(await temporaryDirectory("shared"), "designplane-projects.json");
    const test = await startTestDaemon(PROJECT, { projectsFile, cliFile: await fakeCli() });
    const unlisted = await temporaryProject({});
    expect(await test.call("POST", "/projects/start", { root: unlisted })).toMatchObject({ status: 404 });
    expect(await readDaemonInfo(unlisted)).toBeNull();

    const broken = await temporaryProject({ FAIL: "" });
    await registerProject({ root: broken, name: "broken" }, projectsFile);
    const failed = await test.call("POST", "/projects/start", { root: broken });
    expect(failed).toMatchObject({ status: 500, body: { error: { code: "start_failed" } } });
    expect((failed.body.error as { message: string }).message).toBe("The project stopped before its canvas was up (exit code 3): the fake command line refuses. The log is logs/designplane-dev.log in the project's .designplane folder.");
    expect(await readFile(join(broken, ".designplane", START_LOG_FILE), "utf8")).toContain("the fake command line refuses");
  });
});

describe("stopping a project from the projects home", () => {
  it("stops a project it started by asking that project's daemon, and marks only that one as stoppable", async () => {
    const projectsFile = join(await temporaryDirectory("shared"), "designplane-projects.json");
    const shop = await startTestDaemon(PROJECT, { projectsFile, cliFile: await fakeCli() });
    const blog = await startTestDaemon({ "package.json": JSON.stringify({ name: "blog" }) }, { projectsFile });
    const other = await temporaryProject({ "package.json": JSON.stringify({ name: "other" }) });
    await registerProject({ root: other, name: "other", now: new Date("2020-01-01T00:00:00Z") }, projectsFile);
    const stoppable = async () => Object.fromEntries(projectsOf((await shop.call("GET", "/projects")).body).map(({ name, running, stoppable }) => [name, { running, stoppable }]));

    expect(await stoppable()).toEqual({ "sample-shop": { running: true, stoppable: false }, blog: { running: true, stoppable: false }, other: { running: false, stoppable: false } });
    expect((await shop.call("POST", "/projects/start", { root: other })).body.project).toMatchObject({ running: true, stoppable: true });
    await remember(other);
    const pid = (await readDaemonInfo(other))?.pid;
    expect(await stoppable()).toEqual({ "sample-shop": { running: true, stoppable: false }, blog: { running: true, stoppable: false }, other: { running: true, stoppable: true } });

    // Its own project, a project another process runs, a folder that is not listed and a body without a folder are refused.
    expect(await shop.call("POST", "/projects/stop", { root: shop.projectRoot })).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    const untracked = await shop.call("POST", "/projects/stop", { root: blog.projectRoot });
    expect(untracked).toMatchObject({ status: 409, body: { error: { code: "not_stoppable", message: "blog was not started from this list, so it cannot be stopped from here. Stop it in the terminal that runs it." } } });
    expect(await shop.call("POST", "/projects/stop", { root: await temporaryProject({}) })).toMatchObject({ status: 404 });
    expect(await shop.call("POST", "/projects/stop", { path: other })).toMatchObject({ status: 400 });
    expect((await fetch(`${shop.daemon.url}/projects/stop`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ root: other }) })).status).toBe(401);
    expect(await stoppable()).toMatchObject({ blog: { running: true }, other: { running: true, stoppable: true } });

    const stopped = await shop.call("POST", "/projects/stop", { root: other });
    expect(stopped).toMatchObject({ status: 200, body: { project: { root: other, running: false, stoppable: false, canvasUrl: null } } });
    expect((await stat(join(other, "shutdown-asked"))).isFile()).toBe(true);
    expect(() => process.kill(pid ?? 0, 0)).toThrow();
    // It is gone: its process id may be another process's by the time the test is cleaned up.
    started.splice(0);
    expect(JSON.stringify(stopped.body)).not.toContain("fake-daemon-token");

    // Stopping what has stopped changes nothing, and the other projects were never touched.
    expect(await shop.call("POST", "/projects/stop", { root: other })).toMatchObject({ status: 200, body: { project: { running: false, stoppable: false } } });
    expect(await stoppable()).toEqual({ "sample-shop": { running: true, stoppable: false }, blog: { running: true, stoppable: false }, other: { running: false, stoppable: false } });
  });

  it("does not offer to stop a project that another daemon started", async () => {
    const projectsFile = join(await temporaryDirectory("shared"), "designplane-projects.json");
    const cliFile = await fakeCli();
    const shop = await startTestDaemon(PROJECT, { projectsFile, cliFile });
    const blog = await startTestDaemon({ "package.json": JSON.stringify({ name: "blog" }) }, { projectsFile, cliFile });
    const other = await temporaryProject({ "package.json": JSON.stringify({ name: "other" }) });
    await registerProject({ root: other, name: "other" }, projectsFile);
    expect((await blog.call("POST", "/projects/start", { root: other })).body.project).toMatchObject({ running: true, stoppable: true });
    await remember(other);

    // Starting what already runs gives this daemon no hold on it.
    expect((await shop.call("POST", "/projects/start", { root: other })).body.project).toMatchObject({ running: true, stoppable: false });
    expect(await shop.call("POST", "/projects/stop", { root: other })).toMatchObject({ status: 409, body: { error: { code: "not_stoppable" } } });
    expect(await readDaemonInfo(other)).not.toBeNull();
  });
});

/** A process that never ran: it ends when it is told to, or when the test says so. */
class FakeProcess extends EventEmitter implements ProjectProcess {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn((signal?: NodeJS.Signals) => {
    if (this.obeys) this.end(null, signal ?? "SIGTERM");
    return true;
  });

  constructor(readonly pid: number, readonly obeys = true) {
    super();
  }

  end(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

describe("the processes the projects home started", () => {
  const root = "/home/someone/shop";
  const daemonInfo = (pid: number, projectRoot = root): DesignplaneDaemonInfo => ({
    host: "127.0.0.1", port: 4100, token: "fake-daemon-token", pid, startedAt: "2026-01-01T00:00:00.000Z", projectRoot, devServerOrigin: null, version: "0.0.0",
  });
  const unanswered = () => vi.fn<typeof fetch>(() => Promise.reject(new Error("no daemon in this test")));

  it("asks the daemon of the process it holds to shut down, with that daemon's token, and signals nothing", async () => {
    const child = new FakeProcess(4242);
    const request = vi.fn<typeof fetch>(async () => {
      child.end(0);
      return new Response(null, { status: 202 });
    });
    const started = new StartedProjects({ readDaemonInfo: async () => daemonInfo(4242), fetch: request, graceMs: 2000 });
    started.track(root, child);
    expect(await started.owns(root)).toBe(true);
    expect(await started.stop(root)).toBe(true);
    expect(String(request.mock.calls[0]?.[0])).toBe("http://127.0.0.1:4100/shutdown");
    expect(request.mock.calls[0]?.[1]).toMatchObject({ method: "POST", headers: { authorization: "Bearer fake-daemon-token" } });
    expect(child.kill).not.toHaveBeenCalled();
    expect(await started.owns(root)).toBe(false);
  });

  it("signals the process through its handle when its daemon does not answer", async () => {
    const child = new FakeProcess(4242);
    const started = new StartedProjects({ readDaemonInfo: async () => daemonInfo(4242), fetch: unanswered(), graceMs: 20 });
    started.track(root, child);
    expect(await started.stop(root)).toBe(true);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(await started.owns(root)).toBe(false);
  });

  it("neither asks nor signals for a process that has ended, or for a project it did not start", async () => {
    const child = new FakeProcess(4242);
    const request = unanswered();
    const started = new StartedProjects({ readDaemonInfo: async () => daemonInfo(4242), fetch: request, graceMs: 20 });
    expect(await started.owns(root)).toBe(false);
    expect(await started.stop(root)).toBe(false);

    started.track(root, child);
    child.end(1);
    expect(await started.owns(root)).toBe(false);
    expect(await started.stop(root)).toBe(false);

    // A handle that says it ended, though no exit was seen, is not used either.
    const quiet = new FakeProcess(4343);
    quiet.exitCode = 0;
    started.track(root, quiet);
    expect(await started.owns(root)).toBe(false);
    expect(await started.stop(root)).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(quiet.kill).not.toHaveBeenCalled();
  });

  it("does not take a daemon file that names another process or folder as its own, and never uses its token", async () => {
    const request = unanswered();
    for (const info of [daemonInfo(999), daemonInfo(4242, "/home/someone/blog"), null]) {
      const child = new FakeProcess(4242);
      const started = new StartedProjects({ readDaemonInfo: async () => info, fetch: request, graceMs: 20 });
      started.track(root, child);
      expect(await started.owns(root)).toBe(false);
      // The process is still the one started here, so it is ended through its handle alone.
      expect(await started.stop(root)).toBe(true);
      expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("says so when the process does not end", async () => {
    const child = new FakeProcess(4242, false);
    const started = new StartedProjects({ readDaemonInfo: async () => daemonInfo(4242), fetch: unanswered(), graceMs: 20 });
    started.track(root, child);
    await expect(started.stop(root)).rejects.toMatchObject({ status: 504, code: "stop_timeout" });
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(await started.owns(root)).toBe(true);
  });
});

describe("starting a project's process", () => {
  it("gives up after the time allowed and stops the process that never came up", async () => {
    const root = await temporaryProject({});
    const slow = join(await temporaryDirectory("cli"), "slow.mjs");
    await mkdir(join(root, ".designplane"), { recursive: true });
    await writeFile(slow, "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[4] + '/pid', String(process.pid));\nsetTimeout(() => {}, 60000);\n");
    const failure = await startProjectProcess(root, { cliFile: slow, projectsFile: "/nowhere/projects.json", timeoutMs: 1500 }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 504, code: "start_timeout" });
    const pid = Number(await readFile(join(root, "pid"), "utf8"));
    started.push(pid);
    await expect.poll(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }).toBe(false);
  });
});
