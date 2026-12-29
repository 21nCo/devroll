import type * as ChildProcess from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { get } from "node:http";
import type * as Os from "node:os";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { allocateEphemeralPort, FilePortRegistry, readLocalNameClaims } from "@devroll/dev/ports";
import { startedProcessBirthSignature } from "@devroll/dev/processes";
import type * as DevfnAttach from "@devroll/dev/proxy/attach";
import type { AttachFallback, AttachHandle, PlainNames } from "@devroll/dev/proxy/attach";
import { defaultDiffpanelHome } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stopStartedDaemon } from "../testing/stop-started-daemon.js";
import { openInBrowser, serve, standardLibraryFolder, startReviewDaemon, stopReviewDaemon } from "./index.js";

// DevFn and the browser are fakes: no test claims a name, starts a proxy or opens a window on this computer.
const fakes = vi.hoisted(() => ({
  ensurePlainNames: vi.fn(), attach: vi.fn(), release: vi.fn(), spawn: vi.fn(), userInfo: vi.fn(), hostProgram: vi.fn(),
}));
vi.mock("@diffpanel/git", async (original) => ({
  ...await original<typeof import("@diffpanel/git")>(), hostProgram: fakes.hostProgram,
}));
vi.mock("@devroll/dev/proxy/attach", async (original) => ({
  ...await original<typeof DevfnAttach>(),
  ensurePlainNames: fakes.ensurePlainNames,
  attach: fakes.attach,
}));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof ChildProcess>(), spawn: fakes.spawn }));
// The account's own home directory does not follow HOME, so the tests replace it.
vi.mock("node:os", async (original) => ({ ...await original<typeof Os>(), userInfo: fakes.userInfo }));

const PLAIN_URL = "https://diffpanel.localhost";
const PROXY_PORTS = ["DEVFN_PROXY_ADMIN_PORT", "DEVFN_PROXY_HTTP_PORT", "DEVFN_PROXY_HTTPS_PORT"] as const;
const DECLINED: PlainNames = { ready: false, reason: "Plain names are turned off (test)." };

/** A temporary home directory, so that the standard library folder is never this computer's own. */
let userHome = "";
/** The standard library folder in `userHome`. It also holds DevFn's state folders. */
let home: string;
/** Whether `home` is known to be temporary. Without it, the cleanup must not stop the daemon there. */
let isolated = false;
let stdout: string;
let stderr: string;
let tty: PropertyDescriptor | undefined;
let serving: Promise<void> | undefined;
const proxies: ChildProcess.ChildProcess[] = [];

function setTerminal(isTTY: boolean) {
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: isTTY });
}

function handle(url: string, extra: Partial<AttachHandle> = {}) {
  return { name: "diffpanel", hostname: "diffpanel.localhost", url, urls: [url], release: fakes.release, ...extra } as AttachHandle;
}

beforeEach(async () => {
  userHome = "";
  userHome = await mkdtemp(join(tmpdir(), "diffpanel-plain-name-"));
  for (const name of ["HOME", "USERPROFILE", "APPDATA"]) vi.stubEnv(name, userHome);
  for (const name of ["DIFFPANEL_HOME", "CONDUCTOR_HOME", "XDG_DATA_HOME"]) vi.stubEnv(name, undefined);
  fakes.userInfo.mockReset().mockReturnValue({ homedir: userHome });
  home = defaultDiffpanelHome();
  if (!home.startsWith(userHome)) throw new Error(`The test library ${home} is outside ${userHome}`);
  isolated = true;
  await mkdir(home, { recursive: true });
  vi.stubEnv("XDG_STATE_HOME", home);
  for (const name of PROXY_PORTS) vi.stubEnv(name, undefined);
  tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  setTerminal(true);
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => { stdout += String(text); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((text) => { stderr += String(text); return true; });
  fakes.ensurePlainNames.mockReset().mockResolvedValue({ ready: true });
  fakes.attach.mockReset().mockResolvedValue(handle(PLAIN_URL));
  fakes.release.mockReset().mockResolvedValue(undefined);
  fakes.spawn.mockReset().mockReturnValue({ once: vi.fn(), unref: vi.fn() });
  fakes.hostProgram.mockReset().mockImplementation(async (name: string) => ({ file: join(userHome, "bin", name), env: process.env }));
});

afterEach(async () => {
  try {
    if (isolated) await stopReviewDaemon(home);
    await serving;
  } finally {
    serving = undefined;
    for (const proxy of proxies.splice(0)) proxy.kill("SIGKILL");
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    if (userHome) await rm(userHome, { recursive: true, force: true });
    isolated = false;
  }
});

const discovery = async () => { const { linkPort: port, token } = JSON.parse(await readFile(join(home, "daemon.json"), "utf8")) as { linkPort: number; token: string }; return { port, token }; };

/** Runs `diffpanel serve` until it has printed its address, and returns the daemon's port. */
async function startServing(): Promise<number> {
  serving = serve({ port: "0" });
  void serving.catch(() => undefined);
  await vi.waitFor(() => expect(stdout).toContain("\n"), { timeout: 4_000 });
  return (await discovery()).port;
}

/** A process in a group of its own, standing in for DevFn's Caddy. */
async function startFakeProxy() {
  const { spawn } = await vi.importActual<typeof ChildProcess>("node:child_process");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  proxies.push(child);
  return child;
}

/** Waits until serve has stopped the proxy: with SIGTERM, except on Windows, where a forced stop reports no signal. */
async function proxyStopped(proxy: ChildProcess.ChildProcess) {
  await vi.waitFor(() => {
    if (process.platform === "win32") expect(proxy.exitCode ?? proxy.signalCode).not.toBeNull();
    else expect(proxy.signalCode).toBe("SIGTERM");
  });
}

/** Records a running proxy the way DevFn does in a state folder. */
async function recordProxy(folder: string, pid: number, ports: { adminPort: number; httpPort: number; httpsPort: number }) {
  await mkdir(join(home, folder), { recursive: true });
  await writeFile(join(home, folder, "proxy-owner.json"), JSON.stringify({
    pid, birthSignature: await startedProcessBirthSignature(pid), startedAt: new Date().toISOString(), ports,
  }));
}

/** The proxy ports `serve` asked DevFn for: admin, HTTP and HTTPS. */
function requestedPorts() {
  const { env } = fakes.attach.mock.calls[0]![0] as { env: NodeJS.ProcessEnv };
  return PROXY_PORTS.map((name) => env[name]);
}

/** Starts serve on its own 8443 proxy and verifies the printed URL, isolated state folder and unprivileged ports. */
async function startOwnProxyServing() {
  const proxy = await startFakeProxy();
  fakes.attach.mockImplementation(async () => {
    await recordProxy("devfn-diffpanel", proxy.pid!, { adminPort: 12019, httpPort: 10080, httpsPort: 8443 });
    return handle(`${PLAIN_URL}:8443`);
  });
  await startServing();
  expect(stdout).toBe(`${PLAIN_URL}:8443\n`);
  expect(fakes.attach.mock.calls[0]![0]).toMatchObject({ stateDir: join(home, "devfn-diffpanel") });
  const [adminPort, httpPort, httpsPort] = requestedPorts();
  expect(httpsPort).toBe("8443");
  for (const port of [adminPort, httpPort]) {
    expect(["80", "443", "2019"]).not.toContain(port);
    expect(Number(port)).toBeGreaterThanOrEqual(1024);
  }
  return proxy;
}

const opened = () => fakes.spawn.mock.calls.map(([, args]) => (args as string[]).at(-1));

/** Native HTTP, so Host and Origin reach the daemon as DevFn's proxy forwards them. */
function status(port: number, headers: Record<string, string>): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    get({ host: "127.0.0.1", port, path: "/api/reviews", agent: false, headers, signal: AbortSignal.timeout(2_000) }, (response) => {
      response.on("end", () => resolve(response.statusCode)).on("error", reject).resume();
    }).on("error", reject);
  });
}

it("prints and opens the plain name, and releases it on serve --stop", async () => {
  const port = await startServing();
  expect(stdout).toBe(`${PLAIN_URL}\n`);
  expect(stderr).toBe("");
  expect(opened()).toEqual([join(home, "open.html")]);
  expect(fakes.ensurePlainNames).toHaveBeenCalledWith(expect.objectContaining({ app: "diffpanel", interactive: true }));
  expect(fakes.attach).toHaveBeenCalledWith(expect.objectContaining({ name: "diffpanel", port, plainNames: { ready: true } }));

  expect(fakes.release).not.toHaveBeenCalled();
  await serve({ stop: true });
  await serving;
  expect(fakes.release).toHaveBeenCalledTimes(1);
});

it.each([
  ["linux", "xdg-open", "/usr/bin/xdg-open", []],
  ["darwin", "open", "/usr/bin/open", []],
  ["win32", "rundll32.exe", "C:\\Windows\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler"]],
] as const)("opens a review with the selected %s program", async (platform, name, file, args) => {
  fakes.hostProgram.mockResolvedValueOnce({ file, env: process.env });
  await openInBrowser(PLAIN_URL, platform);
  expect(fakes.hostProgram).toHaveBeenCalledWith(name, process.env);
  expect(fakes.spawn).toHaveBeenCalledWith(file, [...args, PLAIN_URL], expect.objectContaining({ detached: true }));
});

it("prints the address once and serves the review without an opener", async () => {
  fakes.hostProgram.mockRejectedValueOnce(Object.assign(new Error("Program unavailable"), { code: "ENOENT" }));
  const port = await startServing();
  expect(await status(port, {
    "sec-fetch-site": "same-origin", host: "diffpanel.localhost", origin: PLAIN_URL,
  })).toBe(410);
  const { port: appPort, token } = JSON.parse(await readFile(join(home, "daemon.json"), "utf8")) as { port: number; token: string };
  const app = `http://127.0.0.1:${appPort}/api/reviews`;
  expect((await fetch(app)).status).toBe(401);
  expect((await fetch(app, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  expect(stdout).toBe(`${PLAIN_URL}\n`);
  expect(fakes.spawn).not.toHaveBeenCalled();
});

describe("only the library in the standard folder gets the plain name", () => {
  /** Serves the library in `folder`, and stops it once `check` is done. */
  function serveLibrary(folder: string, check: (port: number) => Promise<void>, variable = "DIFFPANEL_HOME") {
    const run = serveAndStop(folder, check, variable);
    // When the test itself times out, the cleanup after it waits for this whole run, which also ends when the daemon
    // does not stop. Every run has ended before the first failure is reported.
    const earlier = serving;
    serving = Promise.allSettled([earlier, run]).then(() => Promise.all([earlier, run])).then(() => undefined);
    void serving.catch(() => undefined);
    return run;
  }

  async function serveAndStop(folder: string, check: (port: number) => Promise<void>, variable: string) {
    vi.stubEnv(variable, folder);
    stdout = "";
    stderr = "";
    const running = serve({ port: "0" });
    void running.catch(() => undefined);
    try {
      // A start that fails is reported itself, not the address that never comes.
      await Promise.race([
        running.then(() => new Promise<never>(() => undefined)),
        vi.waitFor(() => expect(stdout).toContain("\n"), { timeout: 4_000 }),
      ]);
      await check((JSON.parse(await readFile(join(folder, "daemon.json"), "utf8")) as { linkPort: number }).linkPort);
    } finally {
      // Longer than the 5 s limit of one stop, so that its reason is reported, and short enough that a run with a slow
      // start ends within the time limit of the cleanup after the test.
      await stopStartedDaemon(folder, running, 6_000);
      await running.catch(() => undefined);
      vi.stubEnv(variable, undefined);
    }
    // Not in the cleanup, where a start that the cleanup ended would hide the first failure.
    await running;
  }

  it.each(["DIFFPANEL_HOME", "CONDUCTOR_HOME"])("keeps a library in another folder on loopback, without setup or claim (%s)", async (variable) => {
    await serveLibrary(join(userHome, "other"), async (port) => {
      expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
      expect(stderr).toBe(`diffpanel: ${PLAIN_URL} is only for the library in the standard folder, ${home}.\n`);
      expect(opened()).toEqual([join(userHome, "other", "open.html")]);
      expect(await status(port, { "sec-fetch-site": "same-origin", host: `127.0.0.1:${port}` })).toBe(410);
    }, variable);
    expect(fakes.ensurePlainNames).not.toHaveBeenCalled();
    expect(fakes.attach).not.toHaveBeenCalled();
    for (const state of ["devfn", "devfn-diffpanel", "devfn-diffpanel.lock"]) expect(existsSync(join(home, state))).toBe(false);
  });

  it("keeps a library in another folder on loopback when the standard folder does not exist", async () => {
    await rm(home, { recursive: true });
    await serveLibrary(join(userHome, "other"), async (port) => { expect(stdout).toBe(`http://127.0.0.1:${port}\n`); });
    expect(fakes.ensurePlainNames).not.toHaveBeenCalled();
    expect(existsSync(home)).toBe(false);
  });

  it.each(["its path", "a link to it"])("gives the name when DIFFPANEL_HOME is the standard folder (%s)", async (label) => {
    const link = join(userHome, "link");
    if (label === "a link to it") await symlink(home, link, "junction");
    await serveLibrary(label === "a link to it" ? link : home, async () => {
      expect(stdout).toBe(`${PLAIN_URL}\n`);
      expect(stderr).toBe("");
    });
    expect(fakes.release).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.platform === "win32").each([
    { library: "isolated library", standard: false },
    { library: "standard library", standard: true },
  ])("serves the $library at its own address when linked/.. names the other library on disk", async ({ standard }) => {
    const isolatedParent = join(userHome, "isolated");
    const [foldedParent, linkedParent] = standard ? [dirname(home), isolatedParent] : [isolatedParent, dirname(home)];
    const name = basename(home);
    const target = join(linkedParent, "target");
    const link = join(foldedParent, "linked");
    await mkdir(join(isolatedParent, name), { recursive: true });
    await mkdir(target);
    await symlink(target, link, "dir");

    await serveLibrary([link, "..", name].join(sep), async (port) => {
      const address = standard ? PLAIN_URL : `http://127.0.0.1:${port}`;
      expect(stdout).toBe(`${address}\n`);
      expect(fakes.attach).toHaveBeenCalledTimes(standard ? 1 : 0);
    });
  });

  it("keeps a library below another XDG_DATA_HOME on loopback", async () => {
    const data = join(userHome, "xdg-data");
    // Only Linux reads the variable, so the platform is passed here.
    expect(standardLibraryFolder({ XDG_DATA_HOME: data }, "linux", userHome)).toBe(join(userHome, ".local", "share", "diffpanel"));
    vi.stubEnv("XDG_DATA_HOME", data);
    await serveLibrary(join(data, "diffpanel"), async (port) => {
      expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
      expect(stderr).toContain(`is only for the library in the standard folder, ${home}.`);
    });
    expect(fakes.ensurePlainNames).not.toHaveBeenCalled();
    expect(fakes.attach).not.toHaveBeenCalled();
  });

  // On Windows, APPDATA names the standard folder, not the home directory.
  it.skipIf(process.platform === "win32")("keeps a library below a changed HOME on loopback", async () => {
    const standard = home;
    vi.stubEnv("HOME", join(userHome, "changed"));
    home = defaultDiffpanelHome();
    expect(home.startsWith(join(userHome, "changed"))).toBe(true);
    const port = await startServing();
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(`is only for the library in the standard folder, ${standard}.`);
    expect(fakes.ensurePlainNames).not.toHaveBeenCalled();
    expect(fakes.attach).not.toHaveBeenCalled();
  });

  it("stays on loopback when the account has no entry", async () => {
    fakes.userInfo.mockImplementation(() => { throw new Error("uv_os_get_passwd returned ENOENT (test)"); });
    const port = await startServing();
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain("this account has no home directory.");
    expect(fakes.ensurePlainNames).not.toHaveBeenCalled();
    expect(fakes.attach).not.toHaveBeenCalled();
  });

  it("never serves the tab address of one library from another", async () => {
    const page = { "sec-fetch-site": "same-origin" };
    const other = join(userHome, "other");
    const refusesTheName = async (port: number) => {
      expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
      expect(await status(port, { ...page, host: "diffpanel.localhost", origin: PLAIN_URL })).toBe(403);
    };
    await serveLibrary(home, async (port) => {
      expect(stdout).toBe(`${PLAIN_URL}\n`);
      expect(await status(port, { ...page, host: "diffpanel.localhost", origin: PLAIN_URL })).toBe(410);
      // While the first library runs, and below after it has stopped.
      await serveLibrary(other, async (otherPort) => {
        await refusesTheName(otherPort);
        expect(await status(port, { ...page, host: `127.0.0.1:${otherPort}` })).toBe(403);
      });
    });
    await serveLibrary(other, refusesTheName);
    expect(fakes.attach).toHaveBeenCalledTimes(1);
  });
});

it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("releases the name on %s", async (signal) => {
  const before = process.listeners(signal);
  await startServing();
  const added = process.listeners(signal).filter((listener) => !before.includes(listener));
  expect(added).toHaveLength(1);
  added[0]!(signal);
  await serving;
  expect(fakes.release).toHaveBeenCalledTimes(1);
  expect(process.listeners(signal)).toEqual(before);
});

it("lets the review app reach the daemon through the name only", async () => {
  fakes.attach.mockResolvedValue(handle(PLAIN_URL, { urls: [PLAIN_URL, `${PLAIN_URL}:8443`] }));
  const port = await startServing();
  const page = { "sec-fetch-site": "same-origin" };
  expect(await status(port, { ...page, host: "diffpanel.localhost" })).toBe(410);
  expect(await status(port, { ...page, host: "diffpanel.localhost", origin: PLAIN_URL })).toBe(410);
  expect(await status(port, { ...page, host: "diffpanel.localhost:8443", origin: `${PLAIN_URL}:8443` })).toBe(410);
  expect(await status(port, { ...page, host: `127.0.0.1:${port}` })).toBe(410);

  expect(await status(port, { ...page, host: `diffpanel.localhost:${port}` })).toBe(403);
  expect(await status(port, { ...page, host: `localhost:${port}` })).toBe(403);
  expect(await status(port, { ...page, host: "evil.localhost" })).toBe(403);
  expect(await status(port, { host: "diffpanel.localhost", origin: "https://evil.localhost" })).toBe(410);
  const authorization = `Bearer ${(await discovery()).token}`;
  expect(await status(port, { authorization, host: "diffpanel.localhost", origin: "https://evil.localhost" })).toBe(410);
});

it("prints DevFn's port and the reason when the setup is declined", async () => {
  fakes.ensurePlainNames.mockResolvedValue(DECLINED);
  fakes.attach.mockResolvedValue(handle(`${PLAIN_URL}:8443`));
  await startServing();
  expect(stdout).toBe(`${PLAIN_URL}:8443\n`);
  expect(stderr).toContain("Plain names are turned off (test).");
  // With `plainNames`, DevFn would answer with http on the daemon's own port instead of its https port.
  expect(fakes.attach.mock.calls[0]![0]).not.toHaveProperty("plainNames");
});

it.each([true, false])("shares DevFn's running proxy on its ports without the setup (terminal: %s)", async (isTTY) => {
  setTerminal(isTTY);
  await recordProxy("devfn", process.pid, { adminPort: 12019, httpPort: 10080, httpsPort: 10443 });
  fakes.ensurePlainNames.mockResolvedValue(DECLINED);
  await startServing();
  expect(requestedPorts()).toEqual(["12019", "10080", "10443"]);
  expect(fakes.attach.mock.calls[0]![0]).not.toHaveProperty("stateDir");
});

it("starts DevFn's shared proxy only on the ports its projects ask for", async () => {
  vi.stubEnv("DEVFN_PROXY_HTTP_PORT", "18080");
  vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "18443");
  fakes.ensurePlainNames.mockResolvedValue(DECLINED);
  await startServing();
  expect(requestedPorts()).toEqual(["2019", "18080", "18443"]);
  expect(fakes.attach.mock.calls[0]![0]).not.toHaveProperty("stateDir");
});

// Port 443 is DevFn's default on Linux; asking for it gives the same case on every system.
describe("without the setup, where DevFn's shared proxy would need port 443", () => {
  beforeEach(() => {
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
  });

  it.each([true, false])("serves the name on 8443 with a proxy of its own, and stops that one (terminal: %s)", async (isTTY) => {
    setTerminal(isTTY);
    const proxy = await startOwnProxyServing();

    expect(proxy.signalCode).toBeNull();
    // Shared state holds the live name claim without writing proxy-owner.json or proxy-routes.json, so `devroll up`
    // for another app keeps its own ports while `devroll up --name diffpanel` honors the live holder.
    const liveClaims = await readLocalNameClaims(join(home, "devfn"));
    expect(liveClaims.claims).toEqual([expect.objectContaining({
      hostname: "diffpanel.localhost", kind: "attach", pid: process.pid, url: `${PLAIN_URL}:8443`,
    })]);
    expect(existsSync(join(home, "devfn", "proxy-owner.json"))).toBe(false);
    expect(existsSync(join(home, "devfn", "proxy-routes.json"))).toBe(false);

    expect(await stopReviewDaemon(home)).toBe(true);
    expect(fakes.release).toHaveBeenCalledTimes(1);
    await proxyStopped(proxy);
    expect((await readLocalNameClaims(join(home, "devfn"))).claims).toEqual([]);
    expect(existsSync(join(home, "devfn", "proxy-owner.json"))).toBe(false);
    expect(existsSync(join(home, "devfn", "proxy-routes.json"))).toBe(false);
  });

  it("reuses the ports of its own proxy that an earlier serve left running", async () => {
    const proxy = await startFakeProxy();
    await recordProxy("devfn-diffpanel", proxy.pid!, { adminPort: 12019, httpPort: 10080, httpsPort: 8443 });
    await startServing();
    expect(requestedPorts()).toEqual(["12019", "10080", "8443"]);
  });

  it("keeps the proxy running while another serve has its name there, and stops it after a failed attach", async () => {
    const proxy = await startFakeProxy();
    await recordProxy("devfn-diffpanel", proxy.pid!, { adminPort: 12019, httpPort: 10080, httpsPort: 8443 });
    const routes = join(home, "devfn-diffpanel", "proxy-routes.json");
    await writeFile(routes, JSON.stringify({ version: 1, routes: [{
      id: "other:diffpanel", instanceId: "other", hostname: "diffpanel.localhost", targetHost: "127.0.0.1", targetPort: 7377,
      tls: "internal", updatedAt: new Date().toISOString(),
    }] }));
    fakes.attach.mockRejectedValue(new Error("diffpanel.localhost is held by attach process pid 12345."));
    const port = await startServing();
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain("is held by attach process pid 12345.");
    expect(proxy.signalCode).toBeNull();
    await stopReviewDaemon(home);
    await serving;

    await rm(routes);
    stdout = "";
    await startServing();
    await proxyStopped(proxy);
  });
});

it("prints the loopback address and the reason when DevFn has no route for the name", async () => {
  const reason = "diffpanel.localhost is held by attach process pid 12345.";
  fakes.attach.mockResolvedValue({
    ...handle("http://diffpanel.localhost:1"), fallback: true, reason,
  } as unknown as AttachFallback);
  const port = await startServing();
  expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
  expect(stderr).toContain(reason);
  expect(opened()).toEqual([join(home, "open.html")]);
  expect(await status(port, { "sec-fetch-site": "same-origin", host: "diffpanel.localhost" })).toBe(403);
});

it("prints the loopback address and serves when attach throws", async () => {
  fakes.ensurePlainNames.mockResolvedValue(DECLINED);
  fakes.attach.mockRejectedValue(new Error("Caddy was not found (test)."));
  const port = await startServing();
  expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
  expect(stderr).toContain("Caddy was not found (test). Plain names are turned off (test).");
  expect(await status(port, { "sec-fetch-site": "same-origin", host: `127.0.0.1:${port}` })).toBe(410);
});

it("neither prompts nor opens a browser outside a terminal", async () => {
  setTerminal(false);
  await startServing();
  expect(stdout).toBe(`${PLAIN_URL}\n`);
  expect(fakes.ensurePlainNames).toHaveBeenCalledWith(expect.objectContaining({ interactive: false }));
  expect(fakes.spawn).not.toHaveBeenCalled();
});

it("cancels an unfinished attach when serve is stopped, and prints no address", async () => {
  fakes.attach.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("cancelled (test)")), { once: true });
  }));
  serving = serve({ port: "0" });
  await vi.waitFor(() => expect(fakes.attach).toHaveBeenCalled(), { timeout: 4_000 });
  expect(await stopReviewDaemon(home)).toBe(true);
  await serving;
  expect(stdout).toBe("");
  expect(fakes.spawn).not.toHaveBeenCalled();
});

it("reports the stop only once the name is released", async () => {
  let finishRelease!: () => void;
  fakes.release.mockReturnValue(new Promise<void>((resolve) => { finishRelease = resolve; }));
  let stopped = false;
  let stop: Promise<boolean> | undefined;
  try {
    await startServing();
    stop = stopReviewDaemon(home).then((result) => { stopped = true; return result; });
    // The last line checks the result. Until then, a failed stop must not count as an unhandled rejection.
    void stop.catch(() => undefined);
    // A stop that fails before the release is reported itself, not the release that never comes.
    await Promise.race([
      stop.then(() => new Promise<never>(() => undefined)),
      vi.waitFor(() => expect(fakes.release).toHaveBeenCalled(), { timeout: 4_000 }),
    ]);
    // Several polls of the stop, which reports success as soon as the daemon's lock is gone.
    await sleep(200);
    expect(stopped).toBe(false);
  } finally {
    finishRelease();
  }
  expect(await stop).toBe(true);
});

it("releases a name that DevFn hands over while serve is stopping", async () => {
  let finishAttach!: () => void;
  fakes.attach.mockReturnValue(new Promise((resolve) => { finishAttach = () => resolve(handle(PLAIN_URL)); }));
  serving = serve({ port: "0" });
  await vi.waitFor(() => expect(fakes.attach).toHaveBeenCalled(), { timeout: 4_000 });
  const { signal } = fakes.attach.mock.calls[0]![0] as { signal: AbortSignal };
  signal.addEventListener("abort", () => finishAttach(), { once: true });
  expect(await stopReviewDaemon(home)).toBe(true);
  expect(fakes.release).toHaveBeenCalledTimes(1);
  await serving;
  expect(stdout).toBe("");
});

it("stops cleanly when the name cannot be released", async () => {
  fakes.release.mockRejectedValue(new Error("routing lock busy (test)"));
  await startServing();
  expect(await stopReviewDaemon(home)).toBe(true);
  await serving;
  expect(stderr).toContain("could not release https://diffpanel.localhost: Error: routing lock busy (test)");
});

it("closes its store when the close callback fails", async () => {
  const closeStore = vi.spyOn(ReviewStore.prototype, "close");
  const daemon = await startReviewDaemon({
    home, port: 0, assets: join(home, "web"), onClose: () => Promise.reject(new Error("callback failed (test)")),
  });
  await expect(daemon.close()).rejects.toThrow("callback failed (test)");
  expect(closeStore).toHaveBeenCalledTimes(1);
});

/** Records an attach claim for `diffpanel.localhost` the way DevFn does in a state folder. */
async function recordAttachClaim(folder: string, pid: number, birthSignature: string) {
  await mkdir(join(home, folder), { recursive: true });
  const recordedAt = new Date().toISOString();
  await writeFile(join(home, folder, "local-names.json"), JSON.stringify({
    version: 1,
    claims: [{
      hostname: "diffpanel.localhost",
      instanceId: `attach-diffpanel-pid-${pid}-test`,
      invocationId: "00000000-0000-4000-8000-000000000001",
      holder: `attach (pid ${pid})`,
      kind: "attach",
      pid,
      birthSignature,
      recordedAt,
      targetHost: "127.0.0.1",
      targetPort: 7377,
      tls: "internal",
      url: `${PLAIN_URL}:8443`,
      urls: [`${PLAIN_URL}:8443`],
    }],
  }));
}

it("uses its own 8443 proxy when only DEVFN_PROXY_HTTPS_PORT is unprivileged and HTTP stays below 1024", async () => {
  vi.stubEnv("DEVFN_PROXY_HTTP_PORT", "80");
  vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "8443");
  fakes.ensurePlainNames.mockResolvedValue(DECLINED);
  const proxy = await startOwnProxyServing();
  expect(await stopReviewDaemon(home)).toBe(true);
  await proxyStopped(proxy);
  expect((await readLocalNameClaims(join(home, "devfn"))).claims).toEqual([]);
  expect(existsSync(join(home, "devfn", "proxy-owner.json"))).toBe(false);
  expect(existsSync(join(home, "devfn", "proxy-routes.json"))).toBe(false);
});

describe("when setup is ready but the port-less listener cannot start", () => {
  const occupied = "diffpanel.localhost is not available: Caddy listener port 443 is occupied by another process (nginx, pid 99).";

  it("falls back to its own 8443 proxy, accepts that host, and stops the proxy on serve --stop", async () => {
    const proxy = await startFakeProxy();
    fakes.attach
      .mockResolvedValueOnce({ ...handle("http://diffpanel.localhost:1"), fallback: true, reason: occupied } as unknown as AttachFallback)
      .mockImplementationOnce(async () => {
        await recordProxy("devfn-diffpanel", proxy.pid!, { adminPort: 12019, httpPort: 10080, httpsPort: 8443 });
        return handle(`${PLAIN_URL}:8443`);
      });
    const port = await startServing();
    expect(stdout).toBe(`${PLAIN_URL}:8443\n`);
    expect(stderr).toContain(occupied);
    expect(opened()).toEqual([join(home, "open.html")]);
    expect(fakes.attach).toHaveBeenCalledTimes(2);
    expect(fakes.attach.mock.calls[0]![0]).toMatchObject({ plainNames: { ready: true } });
    expect(fakes.attach.mock.calls[1]![0]).toMatchObject({ stateDir: join(home, "devfn-diffpanel") });
    const ownEnv = (fakes.attach.mock.calls[1]![0] as { env: NodeJS.ProcessEnv }).env;
    expect(ownEnv.DEVFN_PROXY_HTTPS_PORT).toBe("8443");
    expect(Number(ownEnv.DEVFN_PROXY_HTTP_PORT)).toBeGreaterThanOrEqual(1024);
    expect(Number(ownEnv.DEVFN_PROXY_ADMIN_PORT)).toBeGreaterThanOrEqual(1024);

    const page = { "sec-fetch-site": "same-origin" };
    expect(await status(port, { ...page, host: "diffpanel.localhost:8443", origin: `${PLAIN_URL}:8443` })).toBe(410);
    expect(await stopReviewDaemon(home)).toBe(true);
    expect(fakes.release).toHaveBeenCalledTimes(1);
    await proxyStopped(proxy);
  });

  it("falls back to loopback when the 8443 proxy also fails", async () => {
    fakes.attach
      .mockResolvedValueOnce({ ...handle("http://diffpanel.localhost:1"), fallback: true, reason: occupied } as unknown as AttachFallback)
      .mockRejectedValueOnce(new Error("Caddy listener port 8443 is occupied by another process."));
    const port = await startServing();
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(occupied);
    expect(stderr).toContain("Caddy listener port 8443 is occupied by another process.");
    expect(await status(port, { "sec-fetch-site": "same-origin", host: "diffpanel.localhost" })).toBe(403);
  });

  it("does not try the 8443 proxy when DevFn's shared proxy is already running", async () => {
    await recordProxy("devfn", process.pid, { adminPort: 2019, httpPort: 80, httpsPort: 443 });
    fakes.attach.mockResolvedValue({ ...handle("http://diffpanel.localhost:1"), fallback: true, reason: occupied } as unknown as AttachFallback);
    const port = await startServing();
    expect(fakes.attach).toHaveBeenCalledTimes(1);
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(occupied);
  });

  it("does not try the 8443 proxy when a live process holds the name", async () => {
    const held = "diffpanel.localhost is not available: diffpanel.localhost is held by attach process pid 12345.";
    fakes.attach.mockResolvedValue({ ...handle("http://diffpanel.localhost:1"), fallback: true, reason: held } as unknown as AttachFallback);
    const port = await startServing();
    expect(fakes.attach).toHaveBeenCalledTimes(1);
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(held);
  });
});

describe("one live owner across the shared and separate proxy folders", () => {
  it.each([
    { label: "setup ready", ready: true },
    { label: "running shared proxy without setup", ready: false },
  ])("stays on loopback when another live serve holds the name in the separate folder ($label)", async ({ ready }) => {
    const holder = await startFakeProxy();
    const signature = await startedProcessBirthSignature(holder.pid!);
    await recordAttachClaim("devfn-diffpanel", holder.pid!, signature!);
    if (!ready) {
      await recordProxy("devfn", process.pid, { adminPort: 2019, httpPort: 80, httpsPort: 443 });
      fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    }
    const port = await startServing();
    expect(fakes.attach).not.toHaveBeenCalled();
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(`diffpanel.localhost is held by attach process pid ${holder.pid}.`);
    expect(await status(port, { "sec-fetch-site": "same-origin", host: "diffpanel.localhost" })).toBe(403);
  });

  it("stays on loopback when a live holder is in the shared folder and serve would use its own 8443 proxy", async () => {
    const holder = await startFakeProxy();
    const signature = await startedProcessBirthSignature(holder.pid!);
    await recordAttachClaim("devfn", holder.pid!, signature!);
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    const port = await startServing();
    expect(fakes.attach).not.toHaveBeenCalled();
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(`diffpanel.localhost is held by attach process pid ${holder.pid}.`);
  });

  it("ignores an exited holder in the separate folder when claiming on the shared proxy", async () => {
    const exited = await startFakeProxy();
    const signature = await startedProcessBirthSignature(exited.pid!);
    const closed = new Promise<void>((resolve) => exited.once("exit", () => resolve()));
    exited.kill("SIGKILL");
    await closed;
    await recordAttachClaim("devfn-diffpanel", exited.pid!, signature!);
    await startServing();
    expect(fakes.attach).toHaveBeenCalledTimes(1);
    expect(stdout).toBe(`${PLAIN_URL}\n`);
  });

  it("blocks a shared-directory DevFn attach for the same name while serving on its own 8443 proxy", async () => {
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    const otherHolder = await startFakeProxy();
    const otherSig = await startedProcessBirthSignature(otherHolder.pid!);
    await mkdir(join(home, "devfn"), { recursive: true });
    await writeFile(join(home, "devfn", "local-names.json"), JSON.stringify({
      version: 1,
      claims: [{
        hostname: "other.localhost",
        instanceId: `attach-other-pid-${otherHolder.pid!}-test`,
        invocationId: "00000000-0000-4000-8000-000000000099",
        holder: `attach (pid ${otherHolder.pid!})`,
        kind: "attach",
        pid: otherHolder.pid!,
        birthSignature: otherSig!,
        recordedAt: new Date().toISOString(),
        targetHost: "127.0.0.1",
        targetPort: 4000,
        tls: "internal",
        url: "https://other.localhost:8443",
        urls: ["https://other.localhost:8443"],
      }],
    }));
    const proxy = await startFakeProxy();
    fakes.attach.mockImplementation(async () => {
      await recordProxy("devfn-diffpanel", proxy.pid!, { adminPort: 12019, httpPort: 10080, httpsPort: 8443 });
      return handle(`${PLAIN_URL}:8443`);
    });
    const port = await startServing();
    expect(stdout).toBe(`${PLAIN_URL}:8443\n`);

    // Free ports, so that the real attach never asks a proxy of this computer, also if the held name did not refuse it.
    const ports = await Promise.all(PROXY_PORTS.map(async (name) => [name, String(await allocateEphemeralPort())]));
    const realAttach = (await vi.importActual<typeof DevfnAttach>("@devroll/dev/proxy/attach")).attach;
    await expect(realAttach({
      name: "diffpanel",
      port,
      stateDir: join(home, "devfn"),
      env: { ...process.env, ...Object.fromEntries(ports) },
      waitForHealth: false,
      registerExitHandlers: false,
    })).rejects.toMatchObject({
      code: "DEVFN_LOCAL_NAME_HELD",
      message: expect.stringContaining(`diffpanel.localhost is held by attach process pid ${process.pid}.`),
    });

    expect(await stopReviewDaemon(home)).toBe(true);
    await proxyStopped(proxy);
    const remaining = await readLocalNameClaims(join(home, "devfn"));
    expect(remaining.claims.map((claim) => claim.hostname)).toEqual(["other.localhost"]);
  });

  it("releases its shared name claim when starting the own 8443 proxy fails", async () => {
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    fakes.attach.mockRejectedValue(new Error("Caddy listener port 8443 is occupied."));
    const port = await startServing();
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect((await readLocalNameClaims(join(home, "devfn"))).claims).toEqual([]);
  });

  /** The live holder `devroll up --name diffpanel` finds: it skips a claim without a live invocation in the registry. */
  async function lifecycleHolder() {
    const registry = new FilePortRegistry(join(home, "devfn", "registry.json"));
    const { invocations } = await registry.read();
    for (const claim of (await readLocalNameClaims(join(home, "devfn"))).claims) {
      if (claim.hostname !== "diffpanel.localhost" || ("cleanupPending" in claim && claim.cleanupPending)) continue;
      const invocation = invocations.find((item) => item.id === claim.invocationId && item.instanceId === claim.instanceId);
      if (!invocation || invocation.state === "stopped" || invocation.state === "failed") continue;
      if (await registry.instanceMayRun(claim.instanceId)) return claim;
    }
    return undefined;
  }
  const sharedInvocations = async () => (await new FilePortRegistry(join(home, "devfn", "registry.json")).read()).invocations;

  it("holds the name against devroll up while serving on its own 8443 proxy, and frees it on stop", async () => {
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    fakes.attach.mockResolvedValue(handle(`${PLAIN_URL}:8443`));
    await startServing();
    expect(await lifecycleHolder()).toMatchObject({ kind: "attach", pid: process.pid });
    const [invocation, ...others] = await sharedInvocations();
    expect(others).toEqual([]);
    expect(invocation).toMatchObject({ projectId: "attach", state: "ready", owners: [{ node: "attach", process: { pid: process.pid } }] });
    // The shared proxy's ports stay free for DevFn.
    expect(invocation).not.toHaveProperty("proxyListenerPorts");

    expect(await stopReviewDaemon(home)).toBe(true);
    expect(await lifecycleHolder()).toBeUndefined();
    expect((await sharedInvocations()).map((item) => item.state)).toEqual(["stopped"]);
  });

  it("stops its own 8443 proxy and frees the name when DevFn's release fails", async () => {
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    fakes.release.mockRejectedValue(new Error("routing lock busy (test)"));
    const proxy = await startOwnProxyServing();
    expect(await lifecycleHolder()).toMatchObject({ kind: "attach", pid: process.pid });

    expect(await stopReviewDaemon(home)).toBe(true);
    await serving;
    expect(stderr).toContain(`could not release ${PLAIN_URL}:8443: Error: routing lock busy (test)`);
    await proxyStopped(proxy);
    expect((await readLocalNameClaims(join(home, "devfn"))).claims).toEqual([]);
    expect((await sharedInvocations()).map((item) => item.state)).toEqual(["stopped"]);
  });

  it("stays on loopback when a running DevFn lifecycle leases the daemon's port in the shared folder", async () => {
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");
    const [pid, recordedAt] = [process.pid, new Date().toISOString()];
    const birthSignature = (await startedProcessBirthSignature(pid))!;
    // The daemon listens by the time serve asks for the setup, so its port is known here.
    fakes.ensurePlainNames.mockImplementation(async () => {
      const { port } = await vi.waitFor(discovery);
      const registry = new FilePortRegistry(join(home, "devfn", "registry.json"), undefined, () => Promise.resolve(true));
      await registry.reserve({
        projectId: "app-1", instanceId: "app-1", invocationId: "app-1-run", profile: "dev", initialState: "ready",
        requests: [{ name: "web", spec: { preferred: port, exact: true } }],
        owners: [{ node: "web", process: { pid, birthSignature, recordedAt } }],
      });
      return DECLINED;
    });
    const port = await startServing();
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(`Port ${port} is leased by running DevFn lifecycle app-1 (service web).`);
    expect(fakes.attach).not.toHaveBeenCalled();
    expect((await readLocalNameClaims(join(home, "devfn"))).claims).toEqual([]);
    expect((await sharedInvocations()).map((item) => item.id)).toEqual(["app-1-run"]);
  });

  it("ends its shared registration when its own 8443 proxy fails to start", async () => {
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    let holderDuringStart: unknown;
    fakes.attach.mockImplementation(async () => {
      holderDuringStart = await lifecycleHolder();
      throw new Error("Caddy listener port 8443 is occupied.");
    });
    await startServing();
    expect(holderDuringStart).toMatchObject({ pid: process.pid });
    expect(await lifecycleHolder()).toBeUndefined();
    expect((await sharedInvocations()).map((item) => item.state)).toEqual(["stopped"]);
  });

  it("ends its shared registration when the name claim cannot be written", async () => {
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    const reserve = FilePortRegistry.prototype.reserve;
    vi.spyOn(FilePortRegistry.prototype, "reserve").mockImplementationOnce(async function (this: FilePortRegistry, input) {
      const planned = await reserve.call(this, input);
      await mkdir(join(home, "devfn", "local-names.json"));
      return planned;
    });
    const port = await startServing();
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(fakes.attach).not.toHaveBeenCalled();
    expect((await sharedInvocations()).map((item) => item.state)).toEqual(["stopped"]);
  });

  it.each(["exited", "cleanup pending"])("leaves another attach's claim and route to DevFn's sweep (%s)", async (label) => {
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    fakes.attach.mockResolvedValue(handle(`${PLAIN_URL}:8443`));
    const other = await startFakeProxy();
    await recordAttachClaim("devfn", other.pid!, (await startedProcessBirthSignature(other.pid!))!);
    const names = join(home, "devfn", "local-names.json");
    if (label === "exited") {
      const closed = new Promise<void>((resolve) => other.once("exit", () => resolve()));
      other.kill("SIGKILL");
      await closed;
    } else {
      const state = JSON.parse(await readFile(names, "utf8")) as { claims: object[] };
      await writeFile(names, JSON.stringify({ ...state, claims: state.claims.map((claim) => ({ ...claim, cleanupPending: true })) }));
    }
    const left = (await readLocalNameClaims(join(home, "devfn"))).claims;
    const routes = join(home, "devfn", "proxy-routes.json");
    await writeFile(routes, JSON.stringify({ version: 1, routes: [{
      id: "left:diffpanel", instanceId: left[0]!.instanceId, hostname: "diffpanel.localhost", targetHost: "127.0.0.1",
      targetPort: 7377, tls: "internal", updatedAt: new Date().toISOString(),
    }] }));
    const routesBefore = await readFile(routes, "utf8");

    // The second serve finds the same state: without the claim, the route would count as a live holder.
    for (let run = 0; run < 2; run += 1) {
      stdout = "";
      await startServing();
      expect(stdout).toBe(`${PLAIN_URL}:8443\n`);
      expect(await lifecycleHolder()).toMatchObject({ pid: process.pid });
      await stopReviewDaemon(home);
      await serving;
      expect((await readLocalNameClaims(join(home, "devfn"))).claims).toEqual(left);
      expect(await readFile(routes, "utf8")).toBe(routesBefore);
    }
  });

  it("detects a live service route holder in proxy-routes.pending.json", async () => {
    const holder = await startFakeProxy();
    const signature = await startedProcessBirthSignature(holder.pid!);
    await mkdir(join(home, "devfn-diffpanel"), { recursive: true });
    await writeFile(join(home, "devfn-diffpanel", "proxy-routes.pending.json"), JSON.stringify({
      version: 1,
      routes: [{
        id: "svc:diffpanel",
        instanceId: "svc-instance",
        hostname: "diffpanel.localhost",
        targetHost: "127.0.0.1",
        targetPort: 7377,
        tls: "internal",
        serviceProcess: { pid: holder.pid!, birthSignature: signature! },
        updatedAt: new Date().toISOString(),
      }],
    }));
    const port = await startServing();
    expect(fakes.attach).not.toHaveBeenCalled();
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(`diffpanel.localhost is held by service process pid ${holder.pid} (svc-instance).`);
  });
});

describe("proxy listener lease and setup-declined shared listener retries", () => {
  const leased443 = "diffpanel.localhost is not available: Proxy listener port 443 is leased by app-1/web. Move that service off port 443.";

  it("retries on its own 8443 proxy when setup is ready and a DevFn service leases proxy listener port 443", async () => {
    const proxy = await startFakeProxy();
    fakes.attach
      .mockResolvedValueOnce({ ...handle("http://diffpanel.localhost:1"), fallback: true, reason: leased443 } as unknown as AttachFallback)
      .mockImplementationOnce(async () => {
        await recordProxy("devfn-diffpanel", proxy.pid!, { adminPort: 12019, httpPort: 10080, httpsPort: 8443 });
        return handle(`${PLAIN_URL}:8443`);
      });
    await startServing();
    expect(stdout).toBe(`${PLAIN_URL}:8443\n`);
    expect(stderr).toContain(leased443);
    expect(fakes.attach).toHaveBeenCalledTimes(2);
    expect(fakes.attach.mock.calls[1]![0]).toMatchObject({ stateDir: join(home, "devfn-diffpanel") });
    expect((await readLocalNameClaims(join(home, "devfn"))).claims).toEqual([
      expect.objectContaining({ hostname: "diffpanel.localhost", kind: "attach", pid: process.pid }),
    ]);

    expect(await stopReviewDaemon(home)).toBe(true);
    await proxyStopped(proxy);
    expect((await readLocalNameClaims(join(home, "devfn"))).claims).toEqual([]);
  });

  it("does not retry on its own 8443 proxy when the target port is leased by a DevFn lifecycle", async () => {
    const targetLeased = "diffpanel.localhost is not available: Port 7377 is leased by running DevFn lifecycle app-1 (service web).";
    fakes.attach.mockResolvedValue({ ...handle("http://diffpanel.localhost:1"), fallback: true, reason: targetLeased } as unknown as AttachFallback);
    const port = await startServing();
    expect(fakes.attach).toHaveBeenCalledTimes(1);
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(targetLeased);
  });

  it.each([true, false])("retries on its own 8443 proxy without setup when a non-DevFn Caddy holds admin port 2019 (terminal: %s)", async (isTTY) => {
    setTerminal(isTTY);
    vi.stubEnv("DEVFN_PROXY_ADMIN_PORT", "2019");
    vi.stubEnv("DEVFN_PROXY_HTTP_PORT", "8080");
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "8443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    const adminBusy = "A non-DevFn Caddy admin endpoint is already running on port 2019.";
    const proxy = await startFakeProxy();
    fakes.attach
      .mockRejectedValueOnce(new Error(adminBusy))
      .mockImplementationOnce(async () => {
        await recordProxy("devfn-diffpanel", proxy.pid!, { adminPort: 12019, httpPort: 10080, httpsPort: 8443 });
        return handle(`${PLAIN_URL}:8443`);
      });
    const port = await startServing();
    expect(stdout).toBe(`${PLAIN_URL}:8443\n`);
    expect(stderr).toContain(DECLINED.reason);
    expect(stderr).toContain(adminBusy);
    expect(fakes.attach).toHaveBeenCalledTimes(2);
    expect(fakes.attach.mock.calls[0]![0]).not.toHaveProperty("stateDir");
    expect(fakes.attach.mock.calls[1]![0]).toMatchObject({ stateDir: join(home, "devfn-diffpanel") });
    const ownEnv = (fakes.attach.mock.calls[1]![0] as { env: NodeJS.ProcessEnv }).env;
    expect(ownEnv.DEVFN_PROXY_HTTPS_PORT).toBe("8443");
    expect(ownEnv.DEVFN_PROXY_ADMIN_PORT).not.toBe("2019");
    expect(Number(ownEnv.DEVFN_PROXY_ADMIN_PORT)).toBeGreaterThanOrEqual(1024);
    expect(Number(ownEnv.DEVFN_PROXY_HTTP_PORT)).toBeGreaterThanOrEqual(1024);
    expect(await status(port, { "sec-fetch-site": "same-origin", host: "diffpanel.localhost:8443", origin: `${PLAIN_URL}:8443` })).toBe(410);

    expect(await stopReviewDaemon(home)).toBe(true);
    await proxyStopped(proxy);
    expect((await readLocalNameClaims(join(home, "devfn"))).claims).toEqual([]);
  });

  it("does not retry on its own 8443 proxy without setup when DevFn's shared proxy is already running", async () => {
    await recordProxy("devfn", process.pid, { adminPort: 2019, httpPort: 8080, httpsPort: 8443 });
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    const adminBusy = "A non-DevFn Caddy admin endpoint is already running on port 2019.";
    fakes.attach.mockRejectedValue(new Error(adminBusy));
    const port = await startServing();
    expect(fakes.attach).toHaveBeenCalledTimes(1);
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(adminBusy);
  });

  it("falls back to loopback and cleans up its shared claim when a setup-declined own-proxy retry also fails", async () => {
    vi.stubEnv("DEVFN_PROXY_ADMIN_PORT", "2019");
    vi.stubEnv("DEVFN_PROXY_HTTP_PORT", "8080");
    vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "8443");
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    const adminBusy = "A non-DevFn Caddy admin endpoint is already running on port 2019.";
    fakes.attach
      .mockRejectedValueOnce(new Error(adminBusy))
      .mockRejectedValueOnce(new Error("Caddy listener port 8443 is occupied."));
    const port = await startServing();
    expect(fakes.attach).toHaveBeenCalledTimes(2);
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
    expect(stderr).toContain(adminBusy);
    expect(stderr).toContain("Caddy listener port 8443 is occupied.");
    expect(stderr).toContain(DECLINED.reason);
    expect((await readLocalNameClaims(join(home, "devfn"))).claims).toEqual([]);
  });
});
