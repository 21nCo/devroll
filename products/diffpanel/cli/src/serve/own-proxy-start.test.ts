import type * as ChildProcess from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type * as Os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultStateDir, FIXED_PUBLIC_ORIGIN_PORT, FORWARD_TARGET_PORT, readLocalNameClaims, type ProxySettings } from "@devroll/dev/ports";
import type * as DevfnPorts from "@devroll/dev/ports";
import type * as DevfnAttach from "@devroll/dev/proxy/attach";
import type { AttachFallback, AttachHandle, AttachOptions, PlainNames } from "@devroll/dev/proxy/attach";
import { defaultDiffpanelHome } from "@diffpanel/storage";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stopStartedDaemon } from "../testing/stop-started-daemon.js";
import { serve } from "./index.js";

const fakes = vi.hoisted(() => ({
  allocateEphemeralPort: vi.fn<() => Promise<number>>(),
  effectiveProxySettings: vi.fn<typeof DevfnPorts.effectiveProxySettings>(),
  ensurePlainNames: vi.fn<() => Promise<PlainNames>>(),
  attach: vi.fn<(options: AttachOptions) => Promise<AttachHandle | AttachFallback>>(),
  spawn: vi.fn(),
  userInfo: vi.fn(),
}));
vi.mock("@devroll/dev/ports", async (original) => {
  const ports = await original<typeof DevfnPorts>();
  return {
    ...ports,
    allocateEphemeralPort: fakes.allocateEphemeralPort,
    effectiveProxySettings: fakes.effectiveProxySettings,
    // Exercise the reserved forward listener on every test platform.
    forwardTargetPortFor: () => ports.FORWARD_TARGET_PORT,
  };
});
vi.mock("@devroll/dev/proxy/attach", async (original) => ({
  ...await original<typeof DevfnAttach>(), attach: fakes.attach, ensurePlainNames: fakes.ensurePlainNames,
}));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof ChildProcess>(), spawn: fakes.spawn }));
vi.mock("node:os", async (original) => ({ ...await original<typeof Os>(), userInfo: fakes.userInfo }));

const HOSTNAME = "diffpanel.localhost";
const OWN_URL = `https://${HOSTNAME}:8443`;
const LEASED = "Proxy listener port 443 is leased by test-app/web. Move that service off port 443.";
const DECLINED = { ready: false, reason: "Plain names are turned off (test)." } as const;
const SHARED_PORTS: ProxySettings = { adminPort: 2019, httpPort: 80, httpsPort: 443 };

let root: string | undefined;
let home: string;
let sharedDir: string;
let serving: Promise<void> | undefined;
let stdout: string;
let stderr: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "diffpanel-own-proxy-start-"));
  for (const name of ["HOME", "USERPROFILE", "APPDATA", "XDG_STATE_HOME"]) vi.stubEnv(name, root);
  for (const name of ["DIFFPANEL_HOME", "CONDUCTOR_HOME", "XDG_DATA_HOME"]) vi.stubEnv(name, undefined);
  fakes.userInfo.mockReturnValue({ homedir: root });
  home = defaultDiffpanelHome();
  await mkdir(home, { recursive: true });
  sharedDir = defaultStateDir();

  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => { stdout += String(text); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((text) => { stderr += String(text); return true; });
  fakes.spawn.mockReturnValue({ once: vi.fn(), unref: vi.fn() });
  fakes.ensurePlainNames.mockResolvedValue({ ready: true });
  fakes.effectiveProxySettings.mockImplementation(async (stateDir) => ({
    running: stateDir === sharedDir, settings: SHARED_PORTS, requested: SHARED_PORTS, owner: null,
  }));
  fakes.allocateEphemeralPort.mockResolvedValueOnce(32019).mockResolvedValue(32080);
});

afterEach(async () => {
  try {
    if (serving) {
      await stopStartedDaemon(home, serving, 4_000);
      await serving;
    }
  } finally {
    serving = undefined;
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

function ownHandle() {
  return { hostname: HOSTNAME, url: OWN_URL, urls: [OWN_URL], release: async () => {} } as AttachHandle;
}

function refuseSharedProxy(reason: string, ready: boolean) {
  if (ready) {
    fakes.attach.mockResolvedValueOnce({
      name: "diffpanel", hostname: HOSTNAME, url: "http://127.0.0.1:1", urls: ["http://127.0.0.1:1"],
      targetHost: "127.0.0.1", targetPort: 1, fallback: true, settingsAccess: "open",
      reason: `${HOSTNAME} is not available: ${reason}`, release: async () => {},
    });
  } else {
    fakes.ensurePlainNames.mockResolvedValue(DECLINED);
    fakes.attach.mockRejectedValueOnce(new Error(reason));
  }
}

async function startServing() {
  serving = serve({ port: "0" });
  await Promise.race([
    serving,
    vi.waitFor(() => expect(stdout).toContain("\n"), { timeout: 4_000 }),
  ]);
}

it.each([true, false])("tries its own proxy when the running shared proxy has a leased listener (setup: %s)", async (ready) => {
  refuseSharedProxy(LEASED, ready);
  fakes.attach.mockResolvedValueOnce(ownHandle());
  await startServing();
  expect(stdout).toBe(`${OWN_URL}\n`);
  expect(stderr).toContain(LEASED);
  expect(fakes.attach).toHaveBeenCalledTimes(2);
  expect(fakes.attach).toHaveBeenLastCalledWith(expect.objectContaining({ stateDir: `${sharedDir}-diffpanel` }));
});

it.each(["Caddy listener port 443 is occupied.", `${HOSTNAME} is held by attach process pid 123.`])(
  "keeps loopback when the running shared proxy refuses with %s",
  async (reason) => {
    refuseSharedProxy(reason, true);
    await startServing();
    expect(stdout).toBe(`http://127.0.0.1:${fakes.attach.mock.calls[0]![0].port}\n`);
    expect(stderr).toContain(reason);
    expect(fakes.attach).toHaveBeenCalledTimes(1);
    expect(fakes.allocateEphemeralPort).not.toHaveBeenCalled();
  },
);

function startWithoutSharedProxy() {
  fakes.ensurePlainNames.mockResolvedValue(DECLINED);
  fakes.effectiveProxySettings.mockResolvedValue({
    running: false, settings: SHARED_PORTS, requested: SHARED_PORTS, owner: null,
  });
  fakes.attach.mockResolvedValue(ownHandle());
}

it("skips port collisions and reserved ports before starting its own proxy", async () => {
  startWithoutSharedProxy();
  fakes.allocateEphemeralPort.mockReset()
    .mockResolvedValueOnce(32019).mockResolvedValueOnce(32019)
    .mockResolvedValueOnce(8443).mockResolvedValueOnce(FIXED_PUBLIC_ORIGIN_PORT)
    .mockResolvedValueOnce(FORWARD_TARGET_PORT).mockResolvedValueOnce(32080);
  await startServing();
  expect(stdout).toBe(`${OWN_URL}\n`);
  expect(fakes.allocateEphemeralPort).toHaveBeenCalledTimes(6);
  expect(fakes.attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    stateDir: `${sharedDir}-diffpanel`,
    env: expect.objectContaining({
      DEVFN_PROXY_ADMIN_PORT: "32019", DEVFN_PROXY_HTTP_PORT: "32080", DEVFN_PROXY_HTTPS_PORT: "8443",
    }),
  }));
});

it("keeps loopback and frees the shared name when every port is unusable", async () => {
  startWithoutSharedProxy();
  fakes.allocateEphemeralPort.mockReset().mockResolvedValue(8443);
  await startServing();
  expect(stdout).toMatch(/^http:\/\/127\.0\.0\.1:\d+\n$/);
  expect(stderr).toContain("Could not allocate a distinct port for Diffpanel's own proxy after 10 attempts.");
  expect(fakes.allocateEphemeralPort).toHaveBeenCalledTimes(10);
  expect(fakes.attach).not.toHaveBeenCalled();
  expect((await readLocalNameClaims(sharedDir)).claims).toEqual([]);
});
