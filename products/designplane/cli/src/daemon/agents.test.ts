import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanUp, temporaryDirectory } from "../test-support.js";
import { agentSystemPrompt, codexRegistration, listsServer, MCP_SERVER_NAME, mcpServerCommand, ownToolAllowed } from "./agents.js";

afterEach(cleanUp);

/** A stand-in for the codex executable: records its arguments and home, and prints a fixed server list. */
async function fakeCodex(listOutput: string): Promise<{ executable: string; log: string }> {
  const directory = await temporaryDirectory("codex");
  const log = join(directory, "calls.log");
  const executable = join(directory, "codex");
  await writeFile(join(directory, "list.txt"), listOutput);
  await writeFile(executable, `#!/bin/sh\necho "$CODEX_HOME|$*" >> "${log}"\nif [ "$2" = "list" ]; then cat "${join(directory, "list.txt")}"; fi\n`);
  await chmod(executable, 0o755);
  return { executable, log };
}

describe("the MCP server agents are given", () => {
  it("is this command line, run with node on the project", () => {
    expect(mcpServerCommand("/pkg/dist/cli.js", "/work/shop")).toEqual({ command: process.execPath, args: ["/pkg/dist/cli.js", "mcp", "--project", "/work/shop"] });
    expect(MCP_SERVER_NAME).toBe("designplane");
  });

  it("explains frames in the system prompt and never suggests skipping permissions", () => {
    const prompt = agentSystemPrompt("app/frames");
    expect(prompt).toContain("app/frames/<screen>/<name>.frame.svelte");
    expect(prompt).not.toMatch(/dangerously|bypass/i);
  });
});

describe("reading codex mcp list", () => {
  it("finds the server in the JSON and table forms", () => {
    expect(listsServer(JSON.stringify([{ name: "other" }, { name: "designplane" }]))).toBe(true);
    expect(listsServer(JSON.stringify({ designplane: { command: "node" } }))).toBe(true);
    expect(listsServer(JSON.stringify({ mcp_servers: { other: {} } }))).toBe(false);
    expect(listsServer("Name         Command\ndesignplane  node cli.js mcp\n")).toBe(true);
    expect(listsServer("Name    Command\nother   designplane\n")).toBe(false);
    expect(listsServer("")).toBe(false);
  });
});

describe("registering in a Codex home", () => {
  it("runs codex mcp add in the chosen home and nothing that loosens its sandbox", async () => {
    const { executable, log } = await fakeCodex("[]");
    const registration = codexRegistration("/pkg/dist/cli.js", executable);
    await registration.registerMcpInHome({ agent: "codex", directory: "/homes/codex-work" });
    await registration.registerMcpInHome({ agent: "claude-code", directory: "/homes/claude" });
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls).toEqual([`/homes/codex-work|mcp add designplane -- ${process.execPath} /pkg/dist/cli.js mcp`]);
    expect(calls.join("\n")).not.toMatch(/dangerously|bypass|danger-full-access/);
  });

  it("reports whether a home lists the server, and null when codex cannot be run", async () => {
    const home = { agent: "codex", directory: null };
    const listed = await fakeCodex(JSON.stringify([{ name: "designplane" }]));
    expect(await codexRegistration("/cli.js", listed.executable).isMcpRegistered(home)).toBe(true);
    const empty = await fakeCodex("[]");
    expect(await codexRegistration("/cli.js", empty.executable).isMcpRegistered(home)).toBe(false);
    expect(await codexRegistration("/cli.js", join(await temporaryDirectory("none"), "codex")).isMcpRegistered(home)).toBeNull();
  });
});

describe("the tools the built-in agent uses without asking", () => {
  it("are Designplane's own, and only the reading ones in a read-only thread", () => {
    expect(ownToolAllowed("mcp__designplane__write_frame", "edit")).toBe(true);
    expect(ownToolAllowed("mcp__designplane__write_frame", "read-only")).toBe(false);
    expect(ownToolAllowed("mcp__designplane__screenshot_frame", "read-only")).toBe(true);
    expect(ownToolAllowed("mcp__designplane__list_projects", "read-only")).toBe(true);
    expect(ownToolAllowed("Bash", "edit")).toBe(false);
    expect(ownToolAllowed("mcp__other__write_frame", "edit")).toBe(false);
  });
});
