import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENTS_USAGE, runAgents } from "./agents.js";

let base: string;

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: { write: (text: string) => out.push(text) > 0 }, stderr: { write: (text: string) => err.push(text) > 0 } },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "iterbar-agents-test-")));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("iterbar agents", () => {
  it("lists the built-in agents and what the adapters file adds or why an entry was skipped", async () => {
    const file = join(base, "adapters.json");
    const none = capture();
    expect(await runAgents(["--file", file], none.io)).toBe(0);
    expect(none.out()).toBe(`Built in: claude-code, codex\nAdapters file: ${file}\nNo other adapters are configured.\n`);

    const adapter = join(base, "my-agent.mjs");
    await writeFile(adapter, `export default {
  kind: "my-agent", versionFloor: "1.0.0",
  description: { displayName: "My Agent" },
  capabilities: { approvals: false, streamingText: false, sessionMcpServers: true, presetChangeable: false },
  start() { throw new Error("not started here"); }, probe: async () => ({ installed: false }),
};\n`);
    await writeFile(file, JSON.stringify({ adapters: [adapter, join(base, "missing.mjs")] }));
    const some = capture();
    expect(await runAgents(["--file", file], some.io)).toBe(0);
    const lines = some.out().trimEnd().split("\n");
    expect(lines.slice(0, 3)).toEqual(["Built in: claude-code, codex", `Adapters file: ${file}`, `loaded   my-agent  (${adapter})`]);
    expect(lines[3]).toMatch(/^skipped {2}.*missing\.mjs: .*ENOENT/);
    expect(some.err()).toBe("");
  });

  it("prints its help, and refuses arguments it does not know", async () => {
    const help = capture();
    expect(await runAgents(["--help"], help.io)).toBe(0);
    expect(help.out()).toBe(AGENTS_USAGE);
    for (const args of [["--file"], ["list"], ["--file", "a.json", "more"]]) {
      const bad = capture();
      expect(await runAgents(args, bad.io)).toBe(2);
      expect(bad.err()).toContain("iterbar agents: unexpected arguments");
      expect(bad.out()).toBe("");
    }
  });
});
