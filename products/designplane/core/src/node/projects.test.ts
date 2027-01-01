import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DesignplaneDaemonInfo } from "./daemon-info.js";
import {
  canvasUrl,
  countProjectFrames,
  forgetProject,
  homeRelativePath,
  listKnownProjects,
  portAnswers,
  PROJECTS_FILE_ENV,
  projectsRegistryFile,
  readProjectsRegistry,
  registerProject,
  runningDaemonPort,
} from "./projects.js";

let base: string;
let file: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "designplane-projects-")));
  file = join(base, "config", "designplane-projects.json");
});
afterEach(() => rm(base, { recursive: true, force: true }));

async function project(name: string): Promise<string> {
  const root = join(base, name);
  await mkdir(root, { recursive: true });
  return root;
}

const daemonInfo = (root: string, port: number): DesignplaneDaemonInfo => ({
  host: "127.0.0.1", port, token: "test-token-not-a-secret", pid: process.pid, startedAt: "2026-01-01T00:00:00.000Z", projectRoot: root, devServerOrigin: null, version: "0.0.1",
});

describe("the projects registry file", () => {
  it("is in the user's config folder unless the environment names another", () => {
    expect(projectsRegistryFile({})).toMatch(/[\\/]\.config[\\/]devroll[\\/]designplane-projects\.json$/);
    expect(projectsRegistryFile({ [PROJECTS_FILE_ENV]: "/elsewhere/projects.json" })).toBe("/elsewhere/projects.json");
  });

  it("registers a project in a private file and updates it on the next start", async () => {
    const root = await project("shop");
    const first = await registerProject({ root, name: "shop", port: 4100, framesDirectory: "src/design", now: new Date("2026-01-01T10:00:00Z") }, file);
    expect(first).toEqual({ root, name: "shop", lastOpenedAt: "2026-01-01T10:00:00.000Z", lastPort: 4100, framesDirectory: "src/design" });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(base, "config"))).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ schemaVersion: 1, projects: [first] });

    // A registration without a daemon keeps what the last daemon recorded.
    await registerProject({ root, name: "shop-renamed", now: new Date("2026-01-02T10:00:00Z") }, file);
    expect(await readProjectsRegistry(file)).toEqual([{ root, name: "shop-renamed", lastOpenedAt: "2026-01-02T10:00:00.000Z", lastPort: 4100, framesDirectory: "src/design" }]);
  });

  it("lists the most recently opened first and drops folders that are gone", async () => {
    const [older, newer, gone] = [await project("older"), await project("newer"), await project("gone")];
    await registerProject({ root: older, name: "older", now: new Date("2026-01-01T00:00:00Z") }, file);
    await registerProject({ root: gone, name: "gone", now: new Date("2026-01-03T00:00:00Z") }, file);
    await registerProject({ root: newer, name: "newer", now: new Date("2026-01-02T00:00:00Z") }, file);
    await rm(gone, { recursive: true });
    expect((await readProjectsRegistry(file)).map(({ name }) => name)).toEqual(["newer", "older"]);
    // Reading changed nothing; the next change writes the list without the missing folder.
    expect((JSON.parse(await readFile(file, "utf8")) as { projects: unknown[] }).projects).toHaveLength(3);
    await registerProject({ root: older, name: "older" }, file);
    expect((JSON.parse(await readFile(file, "utf8")) as { projects: unknown[] }).projects).toHaveLength(2);
  });

  it("treats a missing, corrupt or misshapen file as empty and skips entries that are not projects", async () => {
    expect(await readProjectsRegistry(file)).toEqual([]);
    await mkdir(join(base, "config"));
    await writeFile(file, "{ not json");
    expect(await readProjectsRegistry(file)).toEqual([]);
    await writeFile(file, JSON.stringify({ projects: "none" }));
    expect(await readProjectsRegistry(file)).toEqual([]);
    const root = await project("kept");
    await writeFile(file, JSON.stringify({ projects: [null, { root: 3 }, { root, name: "kept", lastOpenedAt: "2026-01-01T00:00:00.000Z", lastPort: "x" }, { root, name: "twice", lastOpenedAt: "" }] }));
    expect(await readProjectsRegistry(file)).toEqual([{ root, name: "kept", lastOpenedAt: "2026-01-01T00:00:00.000Z", lastPort: null, framesDirectory: null }]);
    // A corrupt file is replaced by the next registration.
    await writeFile(file, "{ not json");
    await registerProject({ root, name: "kept" }, file);
    expect(await readProjectsRegistry(file)).toHaveLength(1);
  });

  it("forgets a project without touching its folder", async () => {
    const root = await project("shop");
    await writeFile(join(root, "keep.txt"), "kept");
    await registerProject({ root, name: "shop" }, file);
    expect(await forgetProject(root, file)).toBe(true);
    expect(await forgetProject(root, file)).toBe(false);
    expect(await readProjectsRegistry(file)).toEqual([]);
    expect(await readFile(join(root, "keep.txt"), "utf8")).toBe("kept");
  });

  it("keeps every entry when many registrations run at once", async () => {
    const roots = await Promise.all(Array.from({ length: 12 }, (_unused, index) => project(`p${index}`)));
    // Separate files' queues are not shared, so half go through a second path to the same file: only the lock orders them.
    const alias = `${base}/config/./designplane-projects.json`;
    await Promise.all(roots.map((root, index) => registerProject({ root, name: `p${index}` }, index % 2 === 0 ? file : alias)));
    expect((await readProjectsRegistry(file)).map(({ name }) => name).sort()).toEqual(roots.map((_root, index) => `p${index}`).sort());
    await expect(stat(`${file}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("takes over a lock left by a process that died", async () => {
    const root = await project("shop");
    await mkdir(join(base, "config"));
    await writeFile(`${file}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(`${file}.lock`, old, old);
    await registerProject({ root, name: "shop" }, file);
    expect(await readProjectsRegistry(file)).toHaveLength(1);
    await expect(stat(`${file}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("takes over the lock of a process that has ended, however new the lock is", async () => {
    const root = await project("shop");
    await mkdir(join(base, "config"));
    await writeFile(`${file}.lock`, JSON.stringify({ pid: spawnSync(process.execPath, ["-e", ""]).pid, token: "gone" }));
    await registerProject({ root, name: "shop" }, file);
    expect(await readProjectsRegistry(file)).toHaveLength(1);
    expect(await readdir(join(base, "config"))).toEqual(["designplane-projects.json"]);
  });

  it("waits for a running process's lock, however old it is, and goes on once it is released", async () => {
    const root = await project("shop");
    await mkdir(join(base, "config"));
    // The process that started this one runs for as long as the test does.
    const held = JSON.stringify({ pid: process.ppid, token: "held" });
    await writeFile(`${file}.lock`, held);
    const old = new Date(Date.now() - 60_000);
    await utimes(`${file}.lock`, old, old);
    const registering = registerProject({ root, name: "shop" }, file);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await readFile(`${file}.lock`, "utf8")).toBe(held);
    expect(await readProjectsRegistry(file)).toEqual([]);
    await rm(`${file}.lock`);
    await registering;
    expect(await readProjectsRegistry(file)).toHaveLength(1);
    expect(await readdir(join(base, "config"))).toEqual(["designplane-projects.json"]);
  });
});

describe("whether a project runs", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

  const listen = () => new Promise<number>((done) => {
    server = createServer().listen(0, "127.0.0.1", () => done((server!.address() as { port: number }).port));
  });

  it("needs a daemon file for this folder, a live process and a port that answers", async () => {
    const root = await project("shop");
    const answers = { portAnswers: () => Promise.resolve(true) };
    expect(await runningDaemonPort(root, { ...answers, readDaemonInfo: () => Promise.resolve(null) })).toBeNull();
    expect(await runningDaemonPort(root, { ...answers, readDaemonInfo: () => Promise.resolve(daemonInfo(join(base, "other"), 4100)) })).toBeNull();
    expect(await runningDaemonPort(root, { readDaemonInfo: () => Promise.resolve(daemonInfo(root, 4100)), portAnswers: () => Promise.resolve(false) })).toBeNull();
    expect(await runningDaemonPort(root, { ...answers, readDaemonInfo: () => Promise.resolve(daemonInfo(root, 4100)) })).toBe(4100);
  });

  it("reads the real daemon file and connects to the real port", async () => {
    const root = await project("shop");
    const port = await listen();
    await mkdir(join(root, ".designplane"));
    await writeFile(join(root, ".designplane", "daemon.json"), JSON.stringify(daemonInfo(root, port)));
    expect(await runningDaemonPort(root)).toBe(port);
    expect(await portAnswers(port)).toBe(true);
    await new Promise<void>((done) => server!.close(() => done()));
    server = undefined;
    expect(await portAnswers(port)).toBe(false);
    expect(await runningDaemonPort(root)).toBeNull();
    // A daemon file whose process is gone.
    await writeFile(join(root, ".designplane", "daemon.json"), JSON.stringify({ ...daemonInfo(root, port), pid: 2 ** 22 + 12345 }));
    expect(await runningDaemonPort(root, { portAnswers: () => Promise.resolve(true) })).toBeNull();
  });
});

describe("the list of known projects", () => {
  it("says what runs, where its canvas is and how much it holds, the current project first, without any token", async () => {
    const [shop, blog] = [await project("shop"), await project("blog")];
    await mkdir(join(shop, "src/design/landing"), { recursive: true });
    await mkdir(join(shop, "src/design/pricing"), { recursive: true });
    await writeFile(join(shop, "src/design/landing/hero.frame.svelte"), "<h1>Hero</h1>\n");
    await writeFile(join(shop, "src/design/landing/footer.frame.svelte"), "<footer></footer>\n");
    await writeFile(join(shop, "src/design/pricing/plans.frame.svelte"), "<p>Plans</p>\n");
    await registerProject({ root: shop, name: "shop", framesDirectory: "src/design", now: new Date("2026-01-01T00:00:00Z") }, file);
    await registerProject({ root: blog, name: "blog", now: new Date("2026-01-02T00:00:00Z") }, file);

    const listed = await listKnownProjects({
      file,
      currentRoot: shop,
      home: base,
      readDaemonInfo: (root) => Promise.resolve(root === shop ? daemonInfo(shop, 4100) : null),
      portAnswers: () => Promise.resolve(true),
    });
    expect(listed).toEqual([
      { root: shop, displayPath: "~/shop", name: "shop", lastOpenedAt: "2026-01-01T00:00:00.000Z", running: true, current: true, canvasUrl: "http://127.0.0.1:4100/", frames: 3, screens: 2, stoppable: false },
      { root: blog, displayPath: "~/blog", name: "blog", lastOpenedAt: "2026-01-02T00:00:00.000Z", running: false, current: false, canvasUrl: null, frames: null, screens: null, stoppable: false },
    ]);
    expect(JSON.stringify(listed)).not.toContain("test-token");
  });

  it("counts nothing for a frames directory that cannot be one", async () => {
    const root = await project("shop");
    expect(await countProjectFrames({ root, framesDirectory: "../outside" })).toBeNull();
    expect(await countProjectFrames({ root, framesDirectory: "src/design" })).toEqual({ frames: 0, screens: 0 });
  });

  it("shortens the home folder and builds the canvas address", () => {
    expect(homeRelativePath("/home/someone/Designplane/shop", "/home/someone")).toBe("~/Designplane/shop");
    expect(homeRelativePath("/home/someone", "/home/someone")).toBe("~");
    expect(homeRelativePath("/home/someone-else/shop", "/home/someone")).toBe("/home/someone-else/shop");
    expect(canvasUrl(4100)).toBe("http://127.0.0.1:4100/");
  });
});
