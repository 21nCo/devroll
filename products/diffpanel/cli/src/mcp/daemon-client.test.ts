import childProcess from "node:child_process";
import fs from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startReviewDaemon } from "../serve/index.js";
import { DaemonClient } from "./daemon-client.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

it.skipIf(process.platform === "win32").each(["request", "event stream"])(
  "refuses the %s before reading a daemon record that belongs to another account",
  async (operation) => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-daemon-owner-"));
    try {
      const daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
      try {
        const client = new DaemonClient({ home });
        const stream = client.events("/api/reviews/missing", 0, AbortSignal.timeout(2_000));
        const { uid } = await stat(home);
        const statSync = fs.statSync;
        const owner = vi.spyOn(fs, "statSync").mockImplementation((path, options) => {
          const entry = statSync(path, options);
          if (path === home && entry) entry.uid = uid + 1;
          return entry;
        });
        syncBuiltinESMExports();
        vi.mocked(readFile).mockClear();
        try {
          const result = operation === "request" ? client.request("GET", "/api/reviews") : stream.next();
          const error: unknown = await result.then(() => null, (error: unknown) => error);
          expect.soft(error).toMatchObject({
            code: "daemon_unavailable",
            message: `${home} belongs to another account. Set DIFFPANEL_HOME to a folder you own.`,
          });
          const paths = vi.mocked(readFile).mock.calls.map(([path]) => path);
          expect.soft(paths).not.toContain(join(home, "daemon.json"));
          expect(paths).not.toContain(join(home, "daemon.lock", "owner.json"));
        } finally {
          owner.mockRestore();
          syncBuiltinESMExports();
          await stream.return(undefined);
        }
      } finally {
        await daemon.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === "win32")("checks the home owner again before starting a missing daemon", async () => {
  const home = await mkdtemp(join(tmpdir(), "diffpanel-daemon-owner-"));
  const { uid } = await stat(home);
  const statSync = fs.statSync;
  let homeChecks = 0;
  const owner = vi.spyOn(fs, "statSync").mockImplementation((path, options) => {
    const entry = statSync(path, options);
    if (path === home && entry && ++homeChecks > 1) entry.uid = uid + 1;
    return entry;
  });
  const spawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => {
    throw new Error("Unexpected daemon spawn");
  });
  syncBuiltinESMExports();
  vi.mocked(readFile).mockClear();
  try {
    const client = new DaemonClient({ home });
    await expect.soft(client.request("GET", "/api/reviews")).rejects.toMatchObject({
      code: "daemon_unavailable",
      message: `${home} belongs to another account. Set DIFFPANEL_HOME to a folder you own.`,
    });
    expect.soft(readFile).toHaveBeenCalledWith(join(home, "daemon.json"), "utf8");
    expect(spawn.mock.calls.length).toBe(0);
  } finally {
    spawn.mockRestore();
    owner.mockRestore();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  }
});
