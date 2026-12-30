import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as DevfnAttach from "@devroll/dev/proxy/attach";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stopStartedDaemon } from "../testing/stop-started-daemon.js";
import { serve } from "./index.js";

// A start that ignored the variable must not claim a name or start a proxy on this computer either.
vi.mock("@devroll/dev/proxy/attach", async (original) => ({
  ...await original<typeof DevfnAttach>(),
  ensurePlainNames: vi.fn().mockRejectedValue(new Error("no plain name (test)")),
  attach: vi.fn().mockRejectedValue(new Error("no proxy (test)")),
}));

let userHome: string;
let tty: PropertyDescriptor | undefined;

beforeEach(async () => {
  userHome = await mkdtemp(join(tmpdir(), "diffpanel-xdg-start-"));
  // The home directory is temporary too, so that a start that ignores the variable never opens a real library.
  vi.stubEnv("HOME", userHome);
  for (const name of ["DIFFPANEL_HOME", "CONDUCTOR_HOME", "XDG_DATA_HOME"]) vi.stubEnv(name, undefined);
  vi.stubEnv("XDG_STATE_HOME", join(userHome, "state"));
  // Without a terminal, serve does not open a browser.
  tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
  else delete (process.stdout as { isTTY?: boolean }).isTTY;
  await rm(userHome, { recursive: true, force: true });
});

// A start on macOS and Windows does not read the variable.
it.skipIf(process.platform !== "linux")("starts the library below XDG_DATA_HOME when only that variable is set", async () => {
  const data = join(userHome, "xdg-data");
  const folder = join(data, "diffpanel");
  const ignored = join(userHome, ".local", "share", "diffpanel");
  vi.stubEnv("XDG_DATA_HOME", data);
  let stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => { stdout += String(text); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  const serving = serve({ port: "0" });
  void serving.catch(() => undefined);
  try {
    // A start that fails is reported itself, not the address that never comes.
    await Promise.race([
      serving.then(() => new Promise<never>(() => undefined)),
      vi.waitFor(() => expect(stdout).toContain("\n"), { timeout: 4_000 }),
    ]);
    expect(existsSync(ignored)).toBe(false);
    const { linkPort: port } = JSON.parse(await readFile(join(folder, "daemon.json"), "utf8")) as { linkPort: number };
    expect(stdout).toBe(`http://127.0.0.1:${port}\n`);
  } finally {
    // Both folders, so that a start that ignored the variable leaves no daemon either, however late it comes.
    await Promise.all([folder, ignored].map((library) => stopStartedDaemon(library, serving)));
    await serving.catch(() => undefined);
  }
  // Not in the cleanup, where a start that the cleanup ended would hide the first failure.
  await serving;
}, 20_000);
