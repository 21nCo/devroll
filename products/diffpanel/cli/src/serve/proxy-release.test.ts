import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { defaultStateDir, FilePortRegistry, readLocalNameClaims, withRoutingLock } from "@devroll/dev/ports";
import type * as DevfnProcesses from "@devroll/dev/processes";
import { startedProcessBirthSignature } from "@devroll/dev/processes";
import { CaddyProxyController } from "@devroll/dev/proxy";
import type * as DevfnAttach from "@devroll/dev/proxy/attach";
import { AttachError, type AttachHandle } from "@devroll/dev/proxy/attach";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachToDevFn } from "./devfn-proxy.js";

// DevFn's attach is a fake that writes real state files: no test claims a name or starts Caddy on this computer.
const fakes = vi.hoisted(() => ({ attach: vi.fn(), release: vi.fn(), stopProcessGroup: vi.fn() }));
vi.mock("@devroll/dev/proxy/attach", async (original) => ({ ...await original<typeof DevfnAttach>(), attach: fakes.attach }));
vi.mock("@devroll/dev/processes", async (original) => ({
  ...await original<typeof DevfnProcesses>(), stopProcessGroup: fakes.stopProcessGroup,
}));

const HOSTNAME = "diffpanel.localhost";
const OWN = `attach-diffpanel-pid-${process.pid}-test`;
const OTHER = "attach-other-pid-1-test";
const RELEASE_FAILED = "the route could not be removed (test)";
const START_FAILED = "activation failed (test) (rollback failed: reload failed (test); cleanup marked pending)";
const STOP_FAILED = "the proxy did not stop (test)";

/** The error of DevFn's attach when its rollback fails too. */
const startFailed = () => new AttachError("DEVFN_ATTACH_STATE_INVALID", START_FAILED, { cleanupPending: true });

let root = "";
let sharedDir: string;
let ownDir: string;
let proxy: ChildProcess;
let supervisor: ChildProcess;
/** Every process a test started, ended after it. */
let children: ChildProcess[];
/** The names claimed in DevFn's shared state at the moment the proxy ended. */
let claimedAtExit: string[] | undefined;
/** Set by `holdStop`; the teardown calls it, also when the test failed before it ended the stop. */
let finishHeldStop: (() => Promise<void>) | undefined;

function route(instanceId: string, hostname: string) {
  return {
    id: `${instanceId}:route`, instanceId, hostname, targetHost: "127.0.0.1", targetPort: 7377, tls: "internal",
    updatedAt: new Date().toISOString(),
  };
}

/** A process in a group of its own, standing in for one of DevFn's. Rejects when it cannot start. */
async function startProcess() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  await once(child, "spawn");
  children.push(child);
  return child;
}

/** Whether the shutdown has begun with every state file in place. It may then go on after the call that began it has ended. */
const shutdownMayStillRun = () => fakes.stopProcessGroup.mock.calls.length > 0 || fakes.release.mock.calls.length > 0
  || fakes.attach.mock.settledResults.some(({ type, value }) => type === "rejected" && value instanceof AttachError);

/** Keeps the stop of the processes pending until the returned function is called. For a stop that keeps the shared name. */
function holdStop() {
  let endStop = () => {};
  fakes.stopProcessGroup.mockReturnValue(new Promise<void>((resolve) => { endStop = resolve; }));
  const looks = vi.spyOn(CaddyProxyController.prototype, "routedInstanceIds");
  finishHeldStop = async () => {
    endStop();
    // A test that failed earlier, such as in its setup, has no shutdown to wait for.
    if (!shutdownMayStillRun()) return;
    // The routes are read once before the stop and once after it, each under DevFn's lock. The second is the last step.
    await vi.waitFor(() => expect(looks).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    await withRoutingLock(ownDir, () => Promise.resolve());
  };
  return endStop;
}

/** DevFn's supervisor as it is recorded while it watches the proxy. */
async function recordSupervisor() {
  const now = new Date().toISOString();
  await writeFile(join(ownDir, "proxy-supervisor.json"), JSON.stringify({
    pid: supervisor.pid, birthSignature: await startedProcessBirthSignature(supervisor.pid!), startedAt: now,
    state: "watching", updatedAt: now, events: [],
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

/** DevFn could start the proxy again for the route that is left. */
async function expectProxyStoppedAndNameClaimed() {
  await vi.waitFor(() => expect(proxyRuns()).toBe(false));
  await expectNameClaimed();
}

const damagedRecords: [string, (path: string) => Promise<void>][] = [
  ["is missing", (path) => rm(path)],
  ["cannot be read", (path) => writeFile(path, "{")],
];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "diffpanel-proxy-release-"));
  vi.stubEnv("XDG_STATE_HOME", root);
  sharedDir = defaultStateDir(process.env);
  if (!sharedDir.startsWith(root)) throw new Error(`The test state ${sharedDir} is outside ${root}`);
  ownDir = `${sharedDir}-diffpanel`;
  for (const name of ["DEVFN_PROXY_ADMIN_PORT", "DEVFN_PROXY_HTTP_PORT"]) vi.stubEnv(name, undefined);
  // DevFn's shared proxy would need an administrator, so serve uses its own.
  vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");

  claimedAtExit = undefined;
  finishHeldStop = undefined;
  children = [];
  proxy = await startProcess();
  supervisor = await startProcess();
  proxy.once("exit", () => {
    try {
      const { claims } = JSON.parse(readFileSync(join(sharedDir, "local-names.json"), "utf8")) as { claims: { hostname: string }[] };
      claimedAtExit = claims.map((claim) => claim.hostname);
    } catch {
      claimedAtExit = [];
    }
  });

  const processes = await vi.importActual<typeof DevfnProcesses>("@devroll/dev/processes");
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
  try {
    await finishHeldStop?.();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

describe("when DevFn's release fails", () => {
  it("stops the proxy that still has this process's route, but keeps the shared name", async () => {
    const attached = await attachOwn();
    await expectNameClaimed();
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    await expectProxyStoppedAndNameClaimed();
  });

  it("does so too when Caddy cannot finish the interrupted route change", async () => {
    // What DevFn's `routes()` does then: it reloads Caddy first.
    vi.spyOn(CaddyProxyController.prototype, "routes").mockRejectedValue(new Error("reload failed (test)"));
    const attached = await attachOwn();
    await writeRoutes([], "proxy-routes.pending.json");
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    await expectProxyStoppedAndNameClaimed();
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
    await expectProxyStoppedAndNameClaimed();
  });

  it("stops the supervisor also while the proxy is down and waits for its restart", async () => {
    const attached = await attachOwn();
    const ended = new Promise((resolve) => proxy.once("exit", resolve));
    proxy.kill("SIGKILL");
    await ended;
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    await vi.waitFor(() => expect(runs(supervisor)).toBe(false));
    await expectNameClaimed();
  });

  it("still stops the proxy when the supervisor does not stop", async () => {
    const attached = await attachOwn();
    const { stopProcessGroup } = await vi.importActual<typeof DevfnProcesses>("@devroll/dev/processes");
    fakes.stopProcessGroup.mockImplementation(async (...args: Parameters<typeof stopProcessGroup>) => {
      if (args[0].pid === supervisor.pid) throw new Error(STOP_FAILED);
      await stopProcessGroup(...args);
    });
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(proxyRuns()).toBe(false);
    expect(runs(supervisor)).toBe(true);
    await expectNameClaimed();
  });

  it.each(damagedRecords)("keeps the shared name when the record of the proxy %s", async (_, damage) => {
    const attached = await attachOwn();
    await damage(join(ownDir, "proxy-owner.json"));
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });

  it("leaves no release for DevFn to try again as the process ends, which would start the proxy again", async () => {
    await attachOwn();
    expect(fakes.attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stateDir: ownDir, registerExitHandlers: false }));
  });

  // The daemon may take 2 of the 5 s of `serve --stop` to end its open requests before it releases the name.
  it("stops waiting within 3 s after a failure, but keeps DevFn's lock until the stop has ended", async () => {
    const endStop = holdStop();
    fakes.release.mockImplementation(async () => {
      await sleep(1_500);
      throw new Error(RELEASE_FAILED);
    });
    const attached = await attachOwn();
    const startedAt = performance.now();
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(performance.now() - startedAt).toBeLessThan(3_000);
    await expectNameClaimed();

    let outcome: unknown = "waiting";
    const nextCommand = withRoutingLock(ownDir, () => Promise.resolve())
      .then(() => { outcome = "ran"; }, (error: unknown) => { outcome = error; });
    try {
      await sleep(300);
      expect(outcome).toBe("waiting");
    } finally {
      endStop();
      await nextCommand;
    }
    expect(outcome).toBe("ran");
    await expectNameClaimed();
  }, 20_000);

  it("keeps the shared name when the route state cannot be read", async () => {
    const attached = await attachOwn();
    await writeFile(join(ownDir, "proxy-routes.json"), "{");
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });

  it("stops the proxy, then frees the shared name, when the route is gone all the same", async () => {
    fakes.release.mockImplementation(async () => {
      await writeRoutes([]);
      throw new Error(RELEASE_FAILED);
    });
    const attached = await attachOwn();
    await expect(attached.release()).rejects.toThrow(RELEASE_FAILED);
    await vi.waitFor(() => expect(claimedAtExit).toEqual([HOSTNAME]));
    await expectNameFree();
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

it("waits to the end of a release without a failure, however long it takes, and has then freed the shared name", async () => {
  fakes.release.mockImplementation(() => writeRoutes([]));
  const stopping = new AbortController();
  const attached = await attachOwn(stopping.signal);
  const now = performance.now.bind(performance);
  stopping.abort();
  // More than any limit has passed since the stop was asked for.
  vi.spyOn(performance, "now").mockImplementation(() => now() + 60_000);
  let endStop = () => {};
  fakes.stopProcessGroup.mockReturnValue(new Promise<void>((resolve) => { endStop = resolve; }));
  let outcome: unknown = "pending";
  const release = attached.release().then(() => { outcome = "released"; }, (error: unknown) => { outcome = error; });
  try {
    await vi.waitFor(() => expect(fakes.stopProcessGroup).toHaveBeenCalled());
    // The 2.5 s that apply after a failure pass once more while the proxy is still ending.
    await sleep(3_000);
    expect(outcome).toBe("pending");
    await expectNameClaimed();
  } finally {
    endStop();
    await release;
  }
  expect(outcome).toBe("released");
  await expectNameFree();
}, 20_000);

it.each(damagedRecords)("frees the shared name after a release without a failure when the record of the proxy %s", async (_, damage) => {
  fakes.release.mockImplementation(() => writeRoutes([]));
  const attached = await attachOwn();
  await damage(join(ownDir, "proxy-owner.json"));
  await attached.release();
  await expectNameFree();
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
      throw startFailed();
    });
  });

  it("stops the proxy that still has this process's route, but keeps the shared name", async () => {
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    await expectProxyStoppedAndNameClaimed();
  });

  it("does so too when the route was never committed", async () => {
    fakes.attach.mockImplementation(async () => {
      await recordAttached();
      await rm(join(ownDir, "proxy-supervisor.json"));
      await writeRoutes([]);
      await writeRoutes([route(OWN, HOSTNAME)], "proxy-routes.pending.json");
      throw startFailed();
    });
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    await expectProxyStoppedAndNameClaimed();
  });

  it("keeps the shared name and reports the start error when Caddy started but was never recorded", async () => {
    fakes.attach.mockImplementation(async () => {
      await recordAttached();
      await rm(join(ownDir, "proxy-owner.json"));
      await rm(join(ownDir, "proxy-supervisor.json"));
      await writeRoutes([]);
      await writeRoutes([route(OWN, HOSTNAME)], "proxy-routes.pending.json");
      throw startFailed();
    });
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });

  it("frees the shared name when the rollback removed the route", async () => {
    fakes.attach.mockImplementation(async () => {
      await recordAttached();
      await writeRoutes([]);
      throw startFailed();
    });
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    await vi.waitFor(() => expect(claimedAtExit).toEqual([HOSTNAME]));
    await expectNameFree();
  });

  // The daemon may take 2 of the 5 s of `serve --stop` to end its open requests before it waits for the start to end.
  it("stops waiting although the proxy does not end", async () => {
    holdStop();
    const startedAt = performance.now();
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    // The start itself takes some time before it fails.
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    await expectNameClaimed();
  }, 20_000);

  it("keeps the shared name and reports the start error when the proxy does not stop either", async () => {
    fakes.stopProcessGroup.mockRejectedValue(new Error(STOP_FAILED));
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });
});

it("waits to the end of the cleanup after a cancelled start that DevFn rolled back, and has then freed the shared name", async () => {
  const stopping = new AbortController();
  const now = performance.now.bind(performance);
  fakes.attach.mockImplementation(async () => {
    await recordAttached();
    stopping.abort();
    await writeRoutes([]);
    // The rollback took longer than the limit that applies after a failure.
    vi.spyOn(performance, "now").mockImplementation(() => now() + 60_000);
    throw new AttachError("DEVFN_ROUTE_UNHEALTHY", "cancelled (test)");
  });
  fakes.stopProcessGroup.mockImplementation(() => sleep(300));
  await expect(attachOwn(stopping.signal)).rejects.toThrow("cancelled (test)");
  await expectNameFree();
});
