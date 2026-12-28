import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { claudeCode } from "../src/claude-code.js";
import { codex } from "../src/codex.js";
import { createAgentSession, probeAgent, type CreateAgentSessionOptions } from "../src/index.js";
import { fakeCli, rejection, startSession, thrown, waitFor, waitGone } from "./helpers.js";

const ADAPTERS = [
  { name: "claude-code", adapter: claudeCode, kind: "claude-code", homeVariable: "CLAUDE_CONFIG_DIR", oldVersion: "2.0.9 (Claude Code)" },
  { name: "codex", adapter: codex, kind: "codex", homeVariable: "CODEX_HOME", oldVersion: "codex-cli 0.99.0" },
] as const;

const PARENT_ONLY = { NODE_V8_COVERAGE: "test-coverage", ANTHROPIC_API_KEY: "example-api-key", OPENAI_API_KEY: "example-api-key", CLAUDECODE: "1", CLAUDE_CONFIG_DIR: "/parent/claude", CODEX_HOME: "/parent/codex", HARNESSFN_TEST_EXTRA: "extra", LC_HARNESSFN_TEST: "C" };
const saved = new Map<string, string | undefined>();

function setParentEnvironment(): void {
  for (const [name, value] of Object.entries(PARENT_ONLY)) {
    saved.set(name, process.env[name]);
    process.env[name] = value;
  }
}

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
});

describe.each(ADAPTERS)("$name adapter", ({ adapter, kind, homeVariable, oldVersion }) => {
  it("gives the agent only the allowed environment and the chosen home", async () => {
    setParentEnvironment();
    const cli = fakeCli(kind);
    const home = path.join(cli.directory, "agent-home");
    const { session, reader } = startSession(adapter, cli, { home, envAllowlist: ["HARNESSFN_TEST_EXTRA"] });
    await session.send({ text: "hello" });
    await reader.until("turn.completed");
    const env = cli.invocations()[0]!.env;
    expect(env).toMatchObject({ PATH: process.env.PATH, HOME: process.env.HOME, [homeVariable]: home, HARNESSFN_TEST_EXTRA: "extra", LC_HARNESSFN_TEST: "C" });
    const others = Object.keys(PARENT_ONLY).filter((name) => name !== homeVariable && name !== "HARNESSFN_TEST_EXTRA" && name !== "LC_HARNESSFN_TEST");
    for (const name of others) expect(env).not.toHaveProperty(name);
  });

  it("leaves the home variable unset for the default home", async () => {
    setParentEnvironment();
    const cli = fakeCli(kind);
    const { session, reader } = startSession(adapter, cli, { home: null });
    await session.send({ text: "hello" });
    await reader.until("turn.completed");
    expect(cli.invocations()[0]!.env).not.toHaveProperty(homeVariable);
    expect(cli.invocations()[0]!.env).not.toHaveProperty("HARNESSFN_TEST_EXTRA");
  });

  it.each<[string, Partial<CreateAgentSessionOptions>]>([
    ["a bypass flag as the model", { model: "--dangerously-skip-permissions" }],
    ["the sandbox bypass alias in MCP arguments", { mcpServers: { test: { command: "test-cli", args: ["--yolo"] } } }],
    ["a bypass mode as the model", { model: "bypassPermissions" }],
    ["a bypass flag as the resume token", { resumeToken: "--dangerously-bypass-approvals-and-sandbox" }],
    ["a bypass mode as the permission", { permission: "bypassPermissions" as never }],
    ["a sandbox bypass as the permission", { permission: "danger-full-access" as never }],
    ["a bypass flag in an MCP server's arguments", { mcpServers: { tools: { command: "node", args: ["server.js", "--approve-for-me"] } } }],
    ["a bypass flag in the executable", { executable: "claude --allow-dangerously-skip-permissions" }],
  ])("refuses %s", (_title, options) => {
    const cli = fakeCli(kind);
    expect(thrown(() => createAgentSession({ adapter, cwd: cli.directory, permission: "edit", executable: cli.executable, ...options }))).toMatchObject({ code: "HARNESSFN_BYPASS_REFUSED" });
    expect(cli.invocations()).toEqual([]);
  });

  it.each<[string, Partial<CreateAgentSessionOptions>]>([
    ["a model that reads as a flag", { model: "-m" }],
    ["a model with spaces", { model: "large --verbose" }],
    ["a relative working directory", { cwd: "project" }],
    ["a relative home", { home: "homes/agent" }],
    ["an unknown permission", { permission: "full" as never }],
    ["a string that would allow each letter separately", { envAllowlist: "EXTRA" as never }],
    ["an allow list entry that is not a variable name", { envAllowlist: ["A=B"] }],
  ])("rejects %s", (_title, options) => {
    const cli = fakeCli(kind);
    expect(thrown(() => createAgentSession({ adapter, cwd: cli.directory, permission: "edit", executable: cli.executable, ...options }))).toMatchObject({ code: "HARNESSFN_INVALID_OPTION" });
    expect(cli.invocations()).toEqual([]);
  });

  it("ignores output it does not understand", async () => {
    const cli = fakeCli(kind, { turns: [[{ raw: { type: "brand.new.event", detail: 1 } }, { line: "not json at all" }, { raw: 42 }, { raw: { type: "item.completed" } }, { raw: { type: "stream_event" } }, { text: "Still fine." }]] });
    const { session, reader } = startSession(adapter, cli);
    await session.send({ text: "hello" });
    expect(await reader.until("turn.completed")).toMatchObject({ status: "completed", error: null });
    expect(reader.of("message.completed")).toMatchObject([{ text: "Still fine.", final: true }]);
  });

  it("reports a crash as a failed turn and a crashed session", async () => {
    const cli = fakeCli(kind, { turns: [[{ text: "Starting.", final: false }, { crash: { code: 3, stderr: "fatal: fake failure" } }]] });
    const { session, reader } = startSession(adapter, cli);
    const turnId = await session.send({ text: "hello" });
    const events = await reader.rest();
    expect(reader.types()).toEqual(["turn.started", "session.started", "message.completed", "turn.completed", "session.ended"]);
    const error = expect.stringMatching(/exited with code 3: fatal: fake failure/);
    expect(events.slice(-2)).toEqual([
      { type: "turn.completed", turnId, status: "failed", usage: null, error },
      { type: "session.ended", reason: "crashed", error },
    ]);
    await session.closed;
    expect(await rejection(session.send({ text: "again" }))).toMatchObject({ code: "HARNESSFN_SESSION_CLOSED" });
    await session.close();
  });

  it("ends the session as crashed when the CLI cannot be started", async () => {
    const cli = fakeCli(kind);
    const { session, reader } = startSession(adapter, cli, { executable: path.join(cli.directory, "missing-cli") });
    const failure = await rejection(session.send({ text: "hello" }));
    expect(["HARNESSFN_SEND_FAILED", "HARNESSFN_SESSION_CLOSED"]).toContain(failure.code);
    const events = await reader.rest();
    expect(events.at(-1)).toMatchObject({ type: "session.ended", reason: "crashed", error: expect.stringMatching(/Could not start/) });
  });

  it("rejects a second message while a turn is running", async () => {
    const cli = fakeCli(kind, { turns: [[{ hang: {} }]] });
    const { session } = startSession(adapter, cli);
    await session.send({ text: "first" });
    expect(await rejection(session.send({ text: "second" }))).toMatchObject({ code: "HARNESSFN_TURN_RUNNING" });
  });

  it("stops the whole process group on close", async () => {
    const cli = fakeCli(kind, { turns: [[{ hang: { child: true } }]] });
    const { session, reader } = startSession(adapter, cli);
    const turnId = await session.send({ text: "hello" });
    await waitFor(() => cli.children().length === 1, "the agent's child process");
    const pids = [cli.invocations()[0]!.pid, ...cli.children()];
    const closing = session.close();
    expect(session.close()).toBe(closing);
    await closing;
    await waitGone(pids);
    const events = await reader.rest();
    expect(events.slice(-2)).toEqual([
      { type: "turn.completed", turnId, status: "cancelled", usage: null, error: null },
      { type: "session.ended", reason: "closed", error: null },
    ]);
    await session.closed;
  });

  it("closes as cancelled when the signal aborts", async () => {
    const cli = fakeCli(kind, { turns: [[{ hang: { child: true } }]] });
    const controller = new AbortController();
    const { session, reader } = startSession(adapter, cli, { signal: controller.signal });
    await session.send({ text: "hello" });
    await waitFor(() => cli.children().length === 1, "the agent's child process");
    const pids = [cli.invocations()[0]!.pid, ...cli.children()];
    controller.abort();
    const events = await reader.rest();
    expect(events.at(-1)).toEqual({ type: "session.ended", reason: "cancelled", error: null });
    await waitGone(pids);
  });

  it("starts nothing when the signal has already aborted", async () => {
    const cli = fakeCli(kind);
    const { session, reader } = startSession(adapter, cli, { signal: AbortSignal.abort() });
    expect(await reader.rest()).toEqual([{ type: "session.ended", reason: "cancelled", error: null }]);
    expect(await rejection(session.send({ text: "hello" }))).toMatchObject({ code: "HARNESSFN_SESSION_CLOSED" });
    expect(cli.invocations()).toEqual([]);
  });

  it("stops a process that ignores SIGTERM", async () => {
    const cli = fakeCli(kind, { turns: [[{ hang: {} }]], ignoreSigterm: true });
    const { session } = startSession(adapter, cli);
    await session.send({ text: "hello" });
    await waitFor(() => cli.inputs().length === 1, "the agent to read the message");
    const pid = cli.invocations()[0]!.pid;
    await session.close();
    await waitGone([pid]);
  });

  describe("probe", () => {
    it("reports a CLI that is not installed", async () => {
      const cli = fakeCli(kind);
      expect(await probeAgent({ adapter, executable: path.join(cli.directory, "missing-cli") })).toEqual({
        installed: false, version: null, meetsVersionFloor: false, signedIn: null, account: null, error: expect.stringMatching(/Could not run/),
      });
    });

    it("reports a version below the floor and a signed-out home", async () => {
      const cli = fakeCli(kind, { version: oldVersion, signedIn: false });
      const home = path.join(cli.directory, "agent-home");
      expect(await probeAgent({ adapter, executable: cli.executable, home })).toMatchObject({ installed: true, meetsVersionFloor: false, signedIn: false, account: null, error: null });
      expect(cli.invocations().map((invocation) => invocation.env[homeVariable])).toEqual([home, home]);
    });
  });
});
