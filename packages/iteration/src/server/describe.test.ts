import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentDescriptionSchema } from "../protocol.js";
import { codexMcpRegistration, homeMcpRegistration } from "./codex-mcp.js";
import { describeAdapter, factsOf, USAGE_REPORTING } from "./describe.js";
import { cleanUp, fakeAgent, LINE_AGENT_DESCRIPTION, lineAgent, temporaryDirectory } from "./test-support.js";

afterEach(cleanUp);

describe("what an adapter says about itself", () => {
  it("is taken at its word, without its executable and usage, which stay in the daemon", () => {
    const { description, executable, usage, homeMcp } = describeAdapter("line-agent", lineAgent().adapter);
    const shown: Record<string, unknown> = { ...LINE_AGENT_DESCRIPTION };
    delete shown.executable;
    delete shown.usage;
    expect(description).toEqual({ kind: "line-agent", ...shown });
    expect(agentDescriptionSchema.parse(description)).toEqual(description);
    expect({ executable, usage, homeMcp }).toEqual({ executable: "lineagent", usage: LINE_AGENT_DESCRIPTION.usage, homeMcp: null });
  });

  it("fills in the two built-in agents for an adapter from before descriptions", () => {
    const claude = describeAdapter("claude-code", fakeAgent("claude-code").adapter);
    expect(claude.description).toMatchObject({
      kind: "claude-code", displayName: "Claude Code", shortName: "Claude", home: { variable: "CLAUDE_CONFIG_DIR" }, mcp: "session",
      commands: { install: "npm install -g @anthropic-ai/claude-code", signIn: "claude /login" }, sessionKeeps: { model: true, permission: true },
      models: [{ id: "opus", label: "opus" }, { id: "sonnet", label: "sonnet" }, { id: "haiku", label: "haiku" }], versionFloor: "1.0.0", mark: null,
    });
    expect({ executable: claude.executable, usage: claude.usage, homeMcp: claude.homeMcp }).toEqual({ executable: "claude", usage: USAGE_REPORTING["claude-code"], homeMcp: null });
    const codex = describeAdapter("codex", fakeAgent("codex").adapter);
    expect(codex.description).toMatchObject({ displayName: "Codex", home: { variable: "CODEX_HOME" }, mcp: "home", sessionKeeps: { model: true, permission: false }, models: [] });
    expect(codex.usage).toEqual(USAGE_REPORTING.codex);
    expect(codex.homeMcp?.addArgs("tools", ["node", "cli.js", "mcp"])).toEqual(["mcp", "add", "tools", "--", "node", "cli.js", "mcp"]);
    expect(describeAdapter("codex", fakeAgent("codex", { presetChangeable: true }).adapter).description.sessionKeeps.permission).toBe(true);
  });

  it("gives an unknown agent that says nothing a name from its kind and no guesses", () => {
    const { description, usage } = describeAdapter("my-agent", fakeAgent("my-agent").adapter);
    expect(description).toMatchObject({ kind: "my-agent", displayName: "My Agent", shortName: "My", home: null, commands: { install: null, signIn: null, update: null }, models: [], mcp: "home" });
    expect(agentDescriptionSchema.safeParse(description).success).toBe(true);
    expect(usage).toEqual({ cachedInInput: false, tokens: "turn", cost: "turn" });
  });

  it("drops a mark that is not plain path data, and ignores a description of the wrong shape", () => {
    const marked = (mark: unknown) => describeAdapter("line-agent", fakeAgent("line-agent", {}, { description: { ...LINE_AGENT_DESCRIPTION, mark } }).adapter).description;
    expect(marked({ viewBox: "0 0 24 24", path: "M0 0\"/><script>alert(1)</script>" })).toMatchObject({ displayName: "Line Agent", mark: null });
    expect(marked({ viewBox: "0 0 24 24\" onload=\"x()", path: "M0 0" }).mark).toBeNull();
    expect(marked(undefined).mark).toBeNull();
    const broken = describeAdapter("line-agent", fakeAgent("line-agent", {}, { description: { ...LINE_AGENT_DESCRIPTION, displayName: 7 } }).adapter).description;
    expect(broken).toMatchObject({ displayName: "Line Agent", home: null, models: [] });
  });

  it("answers by kind for the adapters a daemon runs, and null for any other", () => {
    const adapters = { "claude-code": fakeAgent("claude-code").adapter, "line-agent": lineAgent().adapter };
    expect(factsOf(adapters, "line-agent")?.description.displayName).toBe("Line Agent");
    expect(factsOf(adapters, "codex")).toBeNull();
    expect(factsOf(adapters, "constructor")).toBeNull();
  });
});

/** A stand-in executable: records its home variable and arguments, and prints a fixed server list. */
async function fakeCli(name: string, variable: string, listOutput: string): Promise<{ executable: string; calls: () => Promise<string[]> }> {
  const directory = await temporaryDirectory("cli");
  const log = join(directory, "calls.log");
  const executable = join(directory, name);
  await writeFile(join(directory, "list.txt"), listOutput);
  await writeFile(executable, `#!/bin/sh\necho "$${variable}|$*" >> "${log}"\nif [ "$1" = "servers" ] || [ "$2" = "list" ]; then cat "${join(directory, "list.txt")}"; fi\n`);
  await chmod(executable, 0o755);
  return { executable, calls: async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean) };
}

describe("registering a product's MCP server in agent homes", () => {
  const homeMcp = { addArgs: (name: string, command: readonly string[]) => ["servers", "add", name, ...command], listArgs: ["servers", "list"], lists: (output: string, name: string) => output.includes(`<${name}>`) };
  const homeAgent = () => fakeAgent("home-agent", {}, { description: { ...LINE_AGENT_DESCRIPTION, displayName: "Home Agent", mcp: "home", home: { variable: "HOMEAGENT_DIR", hint: "Its folder." } }, homeMcp });

  it("runs the commands the adapter names, in the chosen home, and reads the list the adapter's way", async () => {
    const cli = await fakeCli("homeagent", "HOMEAGENT_DIR", "<tools>\n");
    const registration = homeMcpRegistration({
      name: "tools", command: ["node", "cli.js", "mcp"], adapters: { "home-agent": homeAgent().adapter, "line-agent": lineAgent().adapter }, executables: { "home-agent": cli.executable },
    });
    await registration.registerMcpInHome({ agent: "home-agent", directory: "/homes/work" });
    expect(await registration.isMcpRegistered({ agent: "home-agent", directory: null })).toBe(true);
    expect(await cli.calls()).toEqual(["/homes/work|servers add tools node cli.js mcp", "|servers list"]);
    // An agent that takes servers per session needs nothing, and starts nothing.
    await registration.registerMcpInHome({ agent: "line-agent", directory: null });
    expect(await registration.isMcpRegistered({ agent: "line-agent", directory: null })).toBe(true);
    expect(await cli.calls()).toHaveLength(2);
  });

  it("says so for an agent it has no adapter for, or that does not say how", async () => {
    const silent = fakeAgent("silent-agent", {}, { description: { ...LINE_AGENT_DESCRIPTION, mcp: "home" } });
    const registration = homeMcpRegistration({ name: "tools", command: ["node"], adapters: { "silent-agent": silent.adapter } });
    await expect(registration.registerMcpInHome({ agent: "gone-agent", directory: null })).rejects.toThrow("No adapter for gone-agent is loaded");
    expect(await registration.isMcpRegistered({ agent: "gone-agent", directory: null })).toBeNull();
    await expect(registration.registerMcpInHome({ agent: "silent-agent", directory: null })).rejects.toThrow("does not say how to add an MCP server");
    expect(await registration.isMcpRegistered({ agent: "silent-agent", directory: null })).toBeNull();
  });

  it("registers in Codex homes as before, and leaves other agents alone", async () => {
    const cli = await fakeCli("codex", "CODEX_HOME", JSON.stringify([{ name: "tools" }]));
    const registration = codexMcpRegistration({ name: "tools", command: ["node", "cli.js", "mcp"], executable: cli.executable });
    await registration.registerMcpInHome({ agent: "codex", directory: "/homes/codex-work" });
    await registration.registerMcpInHome({ agent: "claude-code", directory: "/homes/claude" });
    expect(await registration.isMcpRegistered({ agent: "codex", directory: null })).toBe(true);
    expect(await registration.isMcpRegistered({ agent: "claude-code", directory: null })).toBe(true);
    expect(await cli.calls()).toEqual(["/homes/codex-work|mcp add tools -- node cli.js mcp", "|mcp list --json"]);
  });
});
