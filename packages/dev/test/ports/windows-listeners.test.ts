import { afterEach, expect, it, vi } from "vitest";

const ROWS = [
  "  TCP    127.0.0.1:4100    0.0.0.0:0      LISTENING    101",
  "  TCP    [::]:4101         [::]:0         LISTENING    101",
  "  TCP    [::1]:4102        [::1]:4101     ESTABLISHED  101",
  "  UDP    127.0.0.1:4103    *:*                         101",
  "  UDP    [::]:4104         *:*                         101",
];

const reads = vi.hoisted(() => ({ count: 0 }));

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  // Windows prints IPv6 rows as TCP and UDP too, but `-p tcp` and `-p udp` leave them out.
  execFile: (_file: string, args: string[], _options: object, done: (error: null, result: { stdout: string; stderr: string }) => void) => {
    reads.count += 1;
    const only = args.includes("-p") ? args[args.indexOf("-p") + 1].toUpperCase() : undefined;
    const rows = only ? ROWS.filter((row) => row.trim().startsWith(only) && !row.includes("[")) : ROWS;
    done(null, { stdout: ["Active Connections", "", "  Proto  Local Address  Foreign Address  State  PID", ...rows].join("\r\n"), stderr: "" });
  },
}));

import { scanListenerState } from "../../src/ports/listeners.js";

afterEach(() => vi.unstubAllGlobals());

it("lists the IPv4 and IPv6 listeners of Windows from one read", async () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const scan = await scanListenerState(false);
  expect(reads.count).toBe(1);
  expect(scan.inspection).toEqual({ tcp: true, udp: true, docker: false });
  expect(scan.listeners).toEqual([
    { protocol: "tcp", host: "127.0.0.1", port: 4100, pid: 101, source: "os" },
    { protocol: "tcp", host: "[::]", port: 4101, pid: 101, source: "os" },
    { protocol: "udp", host: "127.0.0.1", port: 4103, pid: 101, source: "os" },
    { protocol: "udp", host: "[::]", port: 4104, pid: 101, source: "os" },
  ]);
});
