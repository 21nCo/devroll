import type * as ChildProcess from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttachFallback, AttachHandle, PlainNames } from "@devfn/proxy/attach";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { serve, stopReviewDaemon } from "./index.js";

// DevFn and the browser are fakes: no test claims a name, starts a proxy or opens a window on this computer.
const fakes = vi.hoisted(() => ({
  ensurePlainNames: vi.fn(), attach: vi.fn(), release: vi.fn(), spawn: vi.fn(),
}));
vi.mock("@devfn/proxy/attach", () => ({ ensurePlainNames: fakes.ensurePlainNames, attach: fakes.attach }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof ChildProcess>(), spawn: fakes.spawn }));

const PLAIN_URL = "https://diffpanel.localhost";
const DECLINED: PlainNames = { ready: false, reason: "Plain names are turned off (test)." };

let home: string;
let stdout: string;
let stderr: string;
let tty: PropertyDescriptor | undefined;
let serving: Promise<void> | undefined;

function setTerminal(isTTY: boolean) {
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: isTTY });
}

function handle(url: string, extra: Partial<AttachHandle> = {}) {
  return { name: "diffpanel", hostname: "diffpanel.localhost", url, urls: [url], release: fakes.release, ...extra } as AttachHandle;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-plain-name-"));
  vi.stubEnv("DIFFPANEL_HOME", home);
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
});

afterEach(async () => {
  try {
    await stopReviewDaemon(home);
    await serving;
  } finally {
    serving = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    await rm(home, { recursive: true, force: true });
  }
});

const discovery = async () => JSON.parse(await readFile(join(home, "daemon.json"), "utf8")) as { port: number; token: string };

/** Runs `diffpanel serve` until it has printed its address, and returns the daemon's port. */
async function startServing(): Promise<number> {
  serving = serve({ port: "0" });
  void serving.catch(() => undefined);
  await vi.waitFor(() => expect(stdout).toContain("\n"), { timeout: 4_000 });
  return (await discovery()).port;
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
  expect(opened()).toEqual([PLAIN_URL]);
  expect(fakes.ensurePlainNames).toHaveBeenCalledWith(expect.objectContaining({ app: "diffpanel", interactive: true }));
  expect(fakes.attach).toHaveBeenCalledWith(expect.objectContaining({ name: "diffpanel", port, plainNames: { ready: true } }));

  expect(fakes.release).not.toHaveBeenCalled();
  await serve({ stop: true });
  await serving;
  expect(fakes.release).toHaveBeenCalledTimes(1);
});

it.each(["SIGINT", "SIGTERM"] as const)("releases the name on %s", async (signal) => {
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
  expect(await status(port, { ...page, host: "diffpanel.localhost" })).toBe(200);
  expect(await status(port, { ...page, host: "diffpanel.localhost", origin: PLAIN_URL })).toBe(200);
  expect(await status(port, { ...page, host: "diffpanel.localhost:8443", origin: `${PLAIN_URL}:8443` })).toBe(200);
  expect(await status(port, { ...page, host: `127.0.0.1:${port}` })).toBe(200);

  expect(await status(port, { ...page, host: `diffpanel.localhost:${port}` })).toBe(403);
  expect(await status(port, { ...page, host: `localhost:${port}` })).toBe(403);
  expect(await status(port, { ...page, host: "evil.localhost" })).toBe(403);
  expect(await status(port, { host: "diffpanel.localhost", origin: "https://evil.localhost" })).toBe(401);
  const authorization = `Bearer ${(await discovery()).token}`;
  expect(await status(port, { authorization, host: "diffpanel.localhost", origin: "https://evil.localhost" })).toBe(403);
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

it("prints the loopback address and the reason when DevFn has no route for the name", async () => {
  const reason = "diffpanel.localhost is held by attach process pid 12345.";
  fakes.attach.mockResolvedValue({
    ...handle("http://diffpanel.localhost:1"), fallback: true, reason,
  } as unknown as AttachFallback);
  const port = await startServing();
  expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
  expect(stderr).toContain(reason);
  expect(opened()).toEqual([`http://127.0.0.1:${port}`]);
  expect(await status(port, { "sec-fetch-site": "same-origin", host: "diffpanel.localhost" })).toBe(403);
});

it("prints the loopback address and serves when attach throws", async () => {
  fakes.ensurePlainNames.mockResolvedValue(DECLINED);
  fakes.attach.mockRejectedValue(new Error("Caddy was not found (test)."));
  const port = await startServing();
  expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
  expect(stderr).toContain("Caddy was not found (test). Plain names are turned off (test).");
  expect(await status(port, { "sec-fetch-site": "same-origin", host: `127.0.0.1:${port}` })).toBe(200);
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

it("stops cleanly when the name cannot be released", async () => {
  fakes.release.mockRejectedValue(new Error("routing lock busy (test)"));
  await startServing();
  expect(await stopReviewDaemon(home)).toBe(true);
  await serving;
  expect(stderr).toContain("could not release https://diffpanel.localhost: Error: routing lock busy (test)");
});
