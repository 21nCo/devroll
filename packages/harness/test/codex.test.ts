import path from "node:path";

import { describe, expect, it } from "vitest";

import { codex, createCodexAdapter } from "../src/codex.js";
import { probeAgent } from "../src/index.js";
import { fakeCli, rejection, startSession, waitFor, waitGone } from "./helpers.js";

describe("Codex adapter", () => {
  it("has the capabilities of one process per turn with no host approvals", () => {
    expect(codex).toMatchObject({ kind: "codex", versionFloor: "0.180.0", capabilities: { approvals: false, streamingText: false, sessionMcpServers: false, presetChangeable: false } });
  });

  it("turns one turn's output into ordered events", async () => {
    const cli = fakeCli("codex", { turns: [[
      { notice: "Project instructions were shortened." },
      { text: "Checking the files." },
      { tool: { name: "shell", input: { command: "ls" }, result: "notes.txt" } },
      { tool: { name: "shell", input: { command: "false" }, result: "", isError: true } },
      { raw: { type: "item.started", item: { id: "item_tool", type: "tool_call", tool: "exec" } } },
      { raw: { type: "item.completed", item: { id: "item_tool", type: "tool_call", tool: "exec" } } },
      { text: "One file: notes.txt." },
    ]] });
    const { session, reader } = startSession(codex, cli);
    const turnId = await session.send({ text: "What is here?" });
    await reader.until("turn.completed");

    expect(reader.types()).toEqual([
      "turn.started", "session.started", "notice", "message.completed",
      "tool.started", "tool.completed", "tool.started", "tool.completed", "tool.started", "tool.completed",
      "message.completed", "turn.completed",
    ]);
    expect(reader.of("session.started")).toEqual([{ type: "session.started", sessionId: "fake-session-1", resumeToken: "fake-session-1", model: null, cliVersion: null }]);
    expect(reader.of("notice")).toEqual([{ type: "notice", turnId, level: "warning", text: "Project instructions were shortened." }]);
    expect(reader.of("message.completed")).toMatchObject([{ turnId, text: "Checking the files.", final: false }, { turnId, text: "One file: notes.txt.", final: true }]);
    expect(reader.of("tool.started")).toMatchObject([{ name: "shell", summary: "ls" }, { name: "shell", summary: "false" }, { name: "exec", summary: "" }]);
    expect(reader.of("tool.completed")).toMatchObject([{ ok: true, summary: "notes.txt" }, { ok: false, summary: "exit code 1" }, { ok: true }]);
    expect(reader.of("tool.completed").map((event) => event.toolCallId)).toEqual(reader.of("tool.started").map((event) => event.toolCallId));
    expect(reader.seen.at(-1)).toEqual({ type: "turn.completed", turnId, status: "completed", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3 }, error: null });
    expect(cli.invocations()[0]!.argv).toEqual(["exec", "--json", "--sandbox", "workspace-write", "--skip-git-repo-check", "-C", cli.directory, "-"]);
    expect(cli.inputs()).toEqual([{ prompt: "What is here?" }]);
  });

  it("starts one process per turn and resumes the thread", async () => {
    const cli = fakeCli("codex", { turns: [[{ text: "One." }], [{ text: "Two." }]] });
    const { session, reader } = startSession(codex, cli, { model: "fake-large", permission: "read-only", appendSystemPrompt: "Answer briefly." });
    const first = await session.send({ text: "first" });
    await reader.until("turn.completed");
    const second = await session.send({ text: "second" });
    await reader.until("turn.completed");

    expect(reader.of("message.completed")).toMatchObject([{ turnId: first, text: "One." }, { turnId: second, text: "Two." }]);
    expect(reader.of("session.started")).toMatchObject([{ sessionId: "fake-session-1", model: "fake-large" }]);
    expect(cli.invocations().map((invocation) => invocation.argv)).toEqual([
      ["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check", "-C", cli.directory, "-m", "fake-large", "-"],
      ["exec", "resume", "--json", "--skip-git-repo-check", "-m", "fake-large", "fake-session-1", "-"],
    ]);
    expect(cli.inputs()).toEqual([{ prompt: "Answer briefly.\n\nfirst" }, { prompt: "second" }]);
  });

  it("continues an earlier conversation from its resume token", async () => {
    const cli = fakeCli("codex");
    const image = path.join(cli.directory, "screenshot.png");
    const { session, reader } = startSession(codex, cli, { resumeToken: "earlier-thread", appendSystemPrompt: "Answer briefly." });
    await session.send({ text: "And now?", attachments: [{ path: image, mediaType: "image/png" }] });
    expect(await reader.until("session.started")).toMatchObject({ sessionId: "earlier-thread", resumeToken: "earlier-thread" });
    await reader.until("turn.completed");
    expect(cli.invocations()[0]!.argv).toEqual(["exec", "resume", "-i", image, "--json", "--skip-git-repo-check", "earlier-thread", "-"]);
    expect(cli.inputs()).toEqual([{ prompt: "And now?" }]);
  });

  it("treats an unlabelled last message as the final answer", async () => {
    const message = (id: string, text: string) => ({ raw: { type: "item.completed", item: { id, type: "agent_message", text } } });
    const cli = fakeCli("codex", { turns: [[message("item_a", "Working."), message("item_b", "Done.")]] });
    const { session, reader } = startSession(codex, cli);
    await session.send({ text: "hello" });
    await reader.until("turn.completed");
    expect(reader.of("message.completed")).toMatchObject([{ text: "Working.", final: false }, { text: "Done.", final: true }]);
  });

  it("cancels a turn by stopping its process group, and resumes on the next message", async () => {
    const cli = fakeCli("codex", { turns: [[{ hang: { child: true } }], [{ text: "Back." }]], ignoreSigterm: true });
    const { session, reader } = startSession(createCodexAdapter({ stopTimeoutMs: 100 }), cli);
    const turnId = await session.send({ text: "Start something long." });
    await waitFor(() => cli.children().length === 1, "the agent's child process");
    const pids = [cli.invocations()[0]!.pid, ...cli.children()];
    await session.cancelTurn();
    expect(await reader.until("turn.completed")).toEqual({ type: "turn.completed", turnId, status: "cancelled", usage: null, error: null });
    await waitGone(pids);

    await session.send({ text: "Still there?" });
    expect(await reader.until("turn.completed")).toMatchObject({ status: "completed" });
    expect(cli.invocations()[1]!.argv.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(reader.of("session.ended")).toEqual([]);
    await session.cancelTurn();
  });

  it("reports a failed turn and stays usable", async () => {
    const cli = fakeCli("codex", { turns: [[{ fail: "The model is overloaded." }], [{ text: "Fine now." }]] });
    const { session, reader } = startSession(codex, cli);
    const turnId = await session.send({ text: "hello" });
    expect(await reader.until("turn.completed")).toEqual({ type: "turn.completed", turnId, status: "failed", usage: null, error: "The model is overloaded." });
    expect(reader.of("notice")).toMatchObject([{ level: "warning", text: "The model is overloaded." }]);
    await session.send({ text: "again" });
    expect(await reader.until("turn.completed")).toMatchObject({ status: "completed", error: null });
  });

  it("has no approvals to answer and says that session MCP servers are not used", async () => {
    const cli = fakeCli("codex");
    const { session, reader } = startSession(codex, cli, { mcpServers: { preview: { command: "node", args: ["preview-server.js"] } } });
    expect(await rejection(session.respond("any", { behavior: "allow" }))).toMatchObject({ code: "HARNESSFN_APPROVALS_UNSUPPORTED" });
    expect(await reader.until("notice")).toMatchObject({ turnId: null, level: "warning" });
    expect(cli.invocations()).toEqual([]);
  });

  it("reads the version and sign-in state without starting a session", async () => {
    const cli = fakeCli("codex");
    expect(await probeAgent({ adapter: codex, executable: cli.executable })).toEqual({
      installed: true, version: "0.180.0", meetsVersionFloor: true, signedIn: true, account: "ChatGPT", error: null,
    });
    expect(cli.invocations().map((invocation) => invocation.argv)).toEqual([["--version"], ["login", "status"]]);
  });
});

it.each([["--yolo", "HARNESSFN_BYPASS_REFUSED"], ["--last", "HARNESSFN_INVALID_OPTION"]])(
  "never resumes with an option reported as a thread id (%s)", async (thread_id, code) => {
    const cli = fakeCli("codex", { turns: [[{ raw: { type: "thread.started", thread_id } }]] });
    const { session, reader } = startSession(codex, cli);
    await session.send({ text: "first" });
    await reader.until("turn.completed");
    await expect(session.send({ text: "second" })).rejects.toMatchObject({ code });
    expect(cli.invocations()).toHaveLength(1);
  },
);
