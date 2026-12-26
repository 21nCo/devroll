import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultStateDir, FilePortRegistry, readLocalNameClaims } from "@devfn/ports";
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
/** The names claimed in DevFn's shared state at the moment the proxy ended. */
let claimedAtExit: string[] | undefined;

function route(instanceId: string, hostname: string) {
  return {
    id: `${instanceId}:route`, instanceId, hostname, targetHost: "127.0.0.1", targetPort: 7377, tls: "internal",
    updatedAt: new Date().toISOString(),
  };
}

async function writeRoutes(routes: object[], file = "proxy-routes.json") {
  await writeFile(join(ownDir, file), JSON.stringify({ version: 1, routes }));
}

/** The separate folder as DevFn leaves it while this process is attached: a running proxy, the claim and the route. */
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
  await writeRoutes([route(OWN, HOSTNAME)]);
}

const attachOwn = () => attachToDevFn({ name: "diffpanel", port: 7377 }, { ready: false, reason: "Turned off (test)." });
const sharedNames = async () => (await readLocalNameClaims(sharedDir)).claims.map((claim) => claim.hostname);
const sharedStates = async () =>
  (await new FilePortRegistry(join(sharedDir, "registry.json")).read()).invocations.map((item) => item.state);
const proxyRuns = () => proxy.exitCode === null && proxy.signalCode === null;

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
  for (const name of ["DEVFN_PROXY_ADMIN_PORT", "DEVFN_PROXY_HTTP_PORT"]) vi.stubEnv(name, undefined);
  // DevFn's shared proxy would need an administrator, so serve uses its own.
  vi.stubEnv("DEVFN_PROXY_HTTPS_PORT", "443");

  claimedAtExit = undefined;
  // A process in a group of its own, standing in for DevFn's Caddy.
  proxy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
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
  if (proxyRuns()) {
    const ended = new Promise((resolve) => proxy.once("exit", resolve));
    proxy.kill("SIGKILL");
    await ended;
  }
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
    expect(fakes.stopProcessGroup).toHaveBeenCalledTimes(1);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });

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

  it("keeps the shared name and reports the start error when the proxy does not stop either", async () => {
    fakes.stopProcessGroup.mockRejectedValue(new Error(STOP_FAILED));
    await expect(attachOwn()).rejects.toThrow(START_FAILED);
    expect(fakes.stopProcessGroup).toHaveBeenCalledTimes(1);
    expect(proxyRuns()).toBe(true);
    await expectNameClaimed();
  });
});
