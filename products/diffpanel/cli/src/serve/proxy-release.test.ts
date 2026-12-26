import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { defaultStateDir, FilePortRegistry, readLocalNameClaims, withRoutingLock } from "@devfn/ports";
import type * as DevfnProcesses from "@devfn/processes";
import { startedProcessBirthSignature } from "@devfn/processes";
import { CaddyProxyController } from "@devfn/proxy";
import type * as DevfnAttach from "@devfn/proxy/attach";
import type { AttachHandle } from "@devfn/proxy/attach";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachToDevFn } from "./devfn-proxy.js";

// DevFn's attach is a fake that writes real state files: no test claims a name or starts Caddy on this computer.
const fakes = vi.hoisted(() => ({ attach: vi.fn(), release: vi.fn(), stopProcessGroup: vi.fn() }));
vi.mock("@devfn/proxy/attach", async (original) => ({ ...await original<typeof DevfnAttach>(), attach: fakes.attach }));
vi.mock("@devfn/processes", async (original) => ({
  ...await original<typeof DevfnProcesses>(), stopProcessGroup: fakes.stopProcessGroup,
}));

const HOSTNAME = "diffpanel.localhost";
const OWN = `attach-diffpanel-pid-${process.pid}-test`;
const OTHER = "attach-other-pid-1-test";
const RELEASE_FAILED = "the route could not be removed (test)";
const START_FAILED = "activation failed (test) (rollback failed: reload failed (test); cleanup marked pending)";
const STOP_FAILED = "the proxy did not stop (test)";

let root = "";
let sharedDir: string;
let ownDir: string;
let proxy: ChildProcess;
let supervisor: ChildProcess;
/** Every process a test started, ended after it. */
let children: ChildProcess[];
/** The names claimed in DevFn's shared state at the moment the proxy ended. */
let claimedAtExit: string[] | undefined;

function route(instanceId: string, hostname: string) {
  return {
    id: `${instanceId}:route`, instanceId, hostname, targetHost: "127.0.0.1", targetPort: 7377, tls: "internal",
    updatedAt: new Date().toISOString(),
  };
}

/** A process in a group of its own, standing in for one of DevFn's. */
function startProcess(script = "setInterval(() => {}, 1000)") {
  const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
  children.push(child);
  return child;
}

/** DevFn's supervisor as it is recorded, by default while it watches the proxy. */
async function recordSupervisor(state = "watching") {
  const now = new Date().toISOString();
  await writeFile(join(ownDir, "proxy-supervisor.json"), JSON.stringify({
    pid: supervisor.pid, birthSignature: await startedProcessBirthSignature(supervisor.pid!), startedAt: now,
    state, updatedAt: now, events: [],
  }));
}

async function writeRoutes(routes: object[], file = "proxy-routes.json") {
  await writeFile(join(ownDir, file), JSON.stringify({ version: 1, routes }));
}

/** The separate folder as DevFn leaves it while this process is attached: a running proxy with its supervisor, the claim and the route. */
async function recordAttached() {
  await mkdir(ownDir, { recursive: true });
  const recordedAt = new Date().toISOString();
  await writeFile(join(ownDir, "proxy-owner.json"), JSON.stringify({
    pid: proxy.pid, birthSignature: await startedProcessBirthSignature(proxy.pid!), startedAt: recordedAt,
    ports: { adminPort: 12019, httpPort: 10080, httpsPort: 8443 },
  }));
  await writeFile(join(ownDir, "local-names.json"), JSON.stringify({ version: 1, claims: [{
    hostname: HOSTNAME, instanceId: OWN, invocationId: "00000000-0000-4000-8000-000000000001",
    holder: `attach (pid ${process.pid})`, kind: "attach", pid: process.pid,
    birthSignature: await startedProcessBirthSignature(process.pid), recordedAt, cleanupPending: true,
  }] }));
  await recordSupervisor();
  await writeRoutes([route(OWN, HOSTNAME)]);
}

const attachOwn = (signal?: AbortSignal) => attachToDevFn({ name: "diffpanel", port: 7377, ...(signal ? { signal } : {}) }, { ready: false, reason: "Turned off (test)." });
const sharedNames = async () => (await readLocalNameClaims(sharedDir)).claims.map((claim) => claim.hostname);
const sharedStates = async () =>
  (await new FilePortRegistry(join(sharedDir, "registry.json")).read()).invocations.map((item) => item.state);
const runs = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;
const proxyRuns = () => runs(proxy);

async function expectNameFree() {
  expect(await sharedNames()).toEqual([]);
  expect(await sharedStates()).toEqual(["stopped"]);
}

async function expectNameClaimed() {
  expect(await sharedNames()).toEqual([HOSTNAME]);
  expect(await sharedStates()).toEqual(["ready"]);
}

async function expectProxyStoppedBeforeNameWasFree() {
  await vi.waitFor(() => expect(claimedAtExit).toEqual([HOSTNAME]));
  await expectNameFree();
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "diffpanel-proxy-release-"));
  vi.stubEnv("XDG_STATE_HOME", root);
  sharedDir = defaultStateDir(process.env);
  if (!sharedDir.startsWith(root)) throw new Error(`The test state ${sharedDir} is outside ${root}`);
  ownDir = `${sharedDir}-diffpanel`;
  for (const name of ["DEVFN_PROXY_ADMIN_PORT", "DEVFN_PROXY_HTTP_PORT", "DEVFN_PROXY_SUPERVISOR"]) vi.stubEnv(name, undefined);
  // DevFn's shared proxy would need an administrator, so serve uses its own.
  vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");

  claimedAtExit = undefined;
  children = [];
  proxy = startProcess();
  supervisor = startProcess();
  proxy.once("exit", () => {
    try {
      const { claims } = JSON.parse(readFileSync(join(sharedDir, "local-names.json"), "utf8")) as { claims: { hostname: string }[] };
      claimedAtExit = claims.map((claim) => claim.hostname);
    } catch {
      claimedAtExit = [];
    }
  });

  const processes = await vi.importActual<typeof DevfnProcesses>("@devfn/processes");
  fakes.stopProcessGroup.mockReset().mockImplementation(processes.stopProcessGroup);
  fakes.release.mockReset().mockRejectedValue(new Error(RELEASE_FAILED));
  fakes.attach.mockReset().mockImplementation(async () => {
    await recordAttached();
    const url = `https://${HOSTNAME}:8443`;
    return { name: "diffpanel", hostname: HOSTNAME, url, urls: [url], release: fakes.release } as unknown as AttachHandle;
  });
});

afterEach(async () => {
  await Promise.all(children.filter(runs).map(async (child) => {
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await ended;
  }));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("when DevFn's release fails", () => {
  it("stops the proxy that still has this process's route, then frees the shared name", async () => {
    const attached = await attachOwn();
    await expectNameClaimed();
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    await expectProxyStoppedBeforeNameWasFree();
  });

  it("does so too when Caddy cannot finish the interrupted route change", async () => {
    // What DevFn's `routes()` does then: it reloads Caddy first.
    vi.spyOn(CaddyProxyController.prototype, "routes").mockRejectedValue(new Error("reload failed (test)"));
    const attached = await attachOwn();
    await writeRoutes([], "proxy-routes.pending.json");
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    await expectProxyStoppedBeforeNameWasFree();
  });

  it("keeps the shared name and reports the first error when the proxy does not stop either", async () => {
    fakes.stopProcessGroup.mockRejectedValue(new Error(STOP_FAILED));
    const attached = await attachOwn();
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });

  it("stops DevFn's supervisor too, which would start the proxy again for the route that is left", async () => {
    const attached = await attachOwn();
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    await vi.waitFor(() => expect(runs(supervisor)).toBe(false));
    await expectProxyStoppedBeforeNameWasFree();
  });

  it("stops the supervisor also while the proxy is down and waits for its restart", async () => {
    const attached = await attachOwn();
    const ended = new Promise((resolve) => proxy.once("exit", resolve));
    proxy.kill("SIGKILL");
    await ended;
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    await vi.waitFor(() => expect(runs(supervisor)).toBe(false));
    await expectNameFree();
  });

  it("keeps the shared name when the supervisor does not stop", async () => {
    const attached = await attachOwn();
    const { stopProcessGroup } = await vi.importActual<typeof DevfnProcesses>("@devfn/processes");
    fakes.stopProcessGroup.mockImplementation(async (...args: Parameters<typeof stopProcessGroup>) => {
      if (args[0].pid === supervisor.pid) throw new Error(STOP_FAILED);
      await stopProcessGroup(...args);
    });
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(proxyRuns()).toBe(false);
    expect(runs(supervisor)).toBe(true);
    await expectNameClaimed();
  });

  it.each([
    ["is missing", (path: string) => rm(path)],
    ["cannot be read", (path: string) => writeFile(path, "{")],
  ])("keeps the shared name when the record of the proxy %s", async (_, damage) => {
    const attached = await attachOwn();
    await damage(join(ownDir, "proxy-owner.json"));
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });

  // DevFn starts the supervisor before it records it, so a supervisor without a record may wait for the routing lock.
  it.each([
    ["no record", () => rm(join(ownDir, "proxy-supervisor.json"))],
    ["an unreadable record", () => writeFile(join(ownDir, "proxy-supervisor.json"), "{")],
    ["only the record of one that stopped", () => recordSupervisor("stopped")],
    ["only the record of one that is gone", async () => {
      const ended = new Promise((resolve) => supervisor.once("exit", resolve));
      supervisor.kill("SIGKILL");
      await ended;
    }],
  ])("stops the proxy but keeps the shared name when the supervisor left %s", async (_, damage) => {
    const attached = await attachOwn();
    await damage();
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(proxyRuns()).toBe(false);
    await expectNameClaimed();
  });

  it("keeps the shared name without a supervisor's record also when supervision is turned off here", async () => {
    // Another DevFn command with supervision on may have started one.
    vi.stubEnv("DEVFN_PROXY_SUPERVISOR", "off");
    const attached = await attachOwn();
    await rm(join(ownDir, "proxy-supervisor.json"));
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(proxyRuns()).toBe(false);
    await expectNameClaimed();
  });

  it("leaves no release for DevFn to try again as the process ends, which would start the proxy again", async () => {
    await attachOwn();
    expect(fakes.attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stateDir: ownDir, registerExitHandlers: false }));
  });

  // The daemon may take 2 of the 5 s of `serve --stop` to end its open requests before it releases the name.
  it("stops waiting within 3 s, but keeps DevFn's lock and the name until the stop has ended", async () => {
    let endStop = () => {};
    fakes.stopProcessGroup.mockReturnValue(new Promise<void>((resolve) => { endStop = resolve; }));
    fakes.release.mockImplementation(async () => {
      await sleep(1_500);
      throw new Error(RELEASE_FAILED);
    });
    const attached = await attachOwn();
    const startedAt = performance.now();
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(performance.now() - startedAt).toBeLessThan(3_000);
    await expectNameClaimed();

    let nextCommandRan = false;
    const nextCommand = withRoutingLock(ownDir, async () => { nextCommandRan = true; });
    await sleep(300);
    expect(nextCommandRan).toBe(false);
    endStop();
    await nextCommand;
    await vi.waitFor(expectNameFree);
  }, 20_000);

  it("stops waiting for a route release that does not end, and keeps the shared name", async () => {
    fakes.release.mockReturnValue(new Promise(() => {}));
    const stopping = new AbortController();
    const attached = await attachOwn(stopping.signal);
    // The time counts from the moment the stop was asked for.
    const now = performance.now.bind(performance);
    stopping.abort();
    vi.spyOn(performance, "now").mockImplementation(() => now() + 2_400);
    const startedAt = now();
    await expect(attached.release()).rejects.toThrow("did not stop in time");
    expect(now() - startedAt).toBeLessThan(2_000);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });

  it("still reports the release error when it comes after the wait has ended", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    let failRelease = () => {};
    fakes.release.mockReturnValue(new Promise((_, reject) => { failRelease = () => reject(new Error(RELEASE_FAILED)); }));
    const stopping = new AbortController();
    const attached = await attachOwn(stopping.signal);
    const now = performance.now.bind(performance);
    stopping.abort();
    vi.spyOn(performance, "now").mockImplementation(() => now() + 2_400);
    await expect(attached.release()).rejects.toThrow("did not stop in time");
    expect(stderr).not.toHaveBeenCalled();
    failRelease();
    await vi.waitFor(() => expect(stderr).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(RELEASE_FAILED)), { timeout: 10_000 });
    await expectProxyStoppedBeforeNameWasFree();
  }, 20_000);

  it("keeps the shared name when the route state cannot be read", async () => {
    const attached = await attachOwn();
    await writeFile(join(ownDir, "proxy-routes.json"), "{");
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });

  it("frees the shared name when the route is gone, although the proxy does not stop", async () => {
    fakes.stopProcessGroup.mockRejectedValue(new Error(STOP_FAILED));
    fakes.release.mockImplementation(async () => {
      await writeRoutes([]);
      throw new Error(RELEASE_FAILED);
    });
    const attached = await attachOwn();
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(proxyRuns()).toBe(true);
    await expectNameFree();
  });

  it("keeps the proxy running for another instance's route, and frees the shared name", async () => {
    const attached = await attachOwn();
    const routes = [route(OWN, HOSTNAME), route(OTHER, "other.localhost")];
    await writeRoutes(routes);
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(fakes.stopProcessGroup).not.toHaveBeenCalled();
    expect(proxyRuns()).toBe(true);
    expect((JSON.parse(await readFile(join(ownDir, "proxy-routes.json"), "utf8")) as { routes: object[] }).routes).toEqual(routes);
    await expectNameFree();
  });
});

it("frees the shared name and reports the stop when only the proxy's stop fails", async () => {
  fakes.stopProcessGroup.mockRejectedValue(new Error(STOP_FAILED));
  fakes.release.mockImplementation(() => writeRoutes([]));
  const attached = await attachOwn();
  await expect(attached.release()).rejects.toThrow(STOP_FAILED);
  await expectNameFree();
});

describe("when the start fails and DevFn's rollback fails too", () => {
  beforeEach(() => {
    fakes.attach.mockImplementation(async () => {
      await recordAttached();
      throw new Error(START_FAILED);
    });
  });

  it("stops the proxy that still has this process's route, then frees the shared name", async () => {
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    await expectProxyStoppedBeforeNameWasFree();
  });

  it("needs no supervisor when the route was never committed, because DevFn starts it only afterwards", async () => {
    fakes.attach.mockImplementation(async () => {
      await recordAttached();
      await rm(join(ownDir, "proxy-supervisor.json"));
      await writeRoutes([]);
      await writeRoutes([route(OWN, HOSTNAME)], "proxy-routes.pending.json");
      throw new Error(START_FAILED);
    });
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    await expectProxyStoppedBeforeNameWasFree();
  });

  it("keeps the shared name and reports the start error when Caddy started but was never recorded", async () => {
    fakes.attach.mockImplementation(async () => {
      await recordAttached();
      await rm(join(ownDir, "proxy-owner.json"));
      await rm(join(ownDir, "proxy-supervisor.json"));
      await writeRoutes([]);
      await writeRoutes([route(OWN, HOSTNAME)], "proxy-routes.pending.json");
      throw new Error(START_FAILED);
    });
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });

  it("keeps the shared name when the route was never committed and the recorded proxy has ended", async () => {
    // A proxy that was started for the route may then run without a record.
    fakes.attach.mockImplementation(async () => {
      await recordAttached();
      await rm(join(ownDir, "proxy-supervisor.json"));
      await writeRoutes([]);
      await writeRoutes([route(OWN, HOSTNAME)], "proxy-routes.pending.json");
      const ended = new Promise((resolve) => proxy.once("exit", resolve));
      proxy.kill("SIGKILL");
      await ended;
      throw new Error(START_FAILED);
    });
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    await expectNameClaimed();
  });

  it("keeps the shared name and reports the start error when the proxy does not stop either", async () => {
    fakes.stopProcessGroup.mockRejectedValue(new Error(STOP_FAILED));
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });
});
