# @harnessfn/core

Runs a local coding-agent CLI (Claude Code or Codex) as a streaming session: you send messages, and read one stream of normalised events (text, tool calls, permission requests, usage) whichever CLI is underneath. It uses the CLI the person already has installed and signed in; it holds no API keys and calls no model API itself.

`harnessfn` is a working name and may change before the first release.

## Install

```sh
npm install @harnessfn/core
```

Node 22 or later, on macOS or Linux. The agent CLI is not installed for you: `claude` 2.1.314 or later, or `codex` 0.180.0 or later, must be on `PATH` (or pass `executable`).

## Usage

```ts
import { createAgentSession, probeAgent } from "@harnessfn/core";
import { claudeCode } from "@harnessfn/core/claude-code";

const probe = await probeAgent({ adapter: claudeCode });
if (!probe.installed || !probe.meetsVersionFloor || probe.signedIn === false) throw new Error(probe.error ?? "Claude Code is not ready.");

const session = createAgentSession({ adapter: claudeCode, cwd: "/path/to/project", permission: "edit" });
await session.send({ text: "Rename the Button component's `kind` prop to `variant`." });

for await (const event of session.events) {
  if (event.type === "message.delta") process.stdout.write(event.text);
  if (event.type === "tool.started") console.log(`\n[${event.name}] ${event.summary}`);
  if (event.type === "approval.requested") {
    // Ask the person; here every request is denied.
    await session.respond(event.approvalId, { behavior: "deny", message: "Not allowed in this example." });
  }
  if (event.type === "turn.completed") {
    console.log(`\n${event.status}`, event.usage);
    await session.close();
  }
}
```

A session takes one turn at a time: `send` rejects while a turn is running. `cancelTurn()` stops the running turn and keeps the session; `close()` stops everything the session started and resolves once it is gone. `events` has one consumer and ends after `session.ended`.

To continue a conversation later, keep the `resumeToken` from `session.started` and pass it as `resumeToken` to a new session.

### Events

| Event | Meaning |
| --- | --- |
| `session.started` | The CLI named the conversation. Carries the `resumeToken`, model and CLI version when known. Arrives during the first turn. |
| `turn.started`, `turn.completed` | One `send`. `status` is `completed`, `cancelled` or `failed`; `usage` holds token counts and, for Claude Code, the cost the CLI reports. See "Usage and context size". |
| `message.delta`, `message.completed` | Assistant text. `final` marks the turn's answer, as opposed to commentary between tool calls. |
| `tool.started`, `tool.completed` | A tool call with a one-line summary, and whether it succeeded. |
| `approval.requested`, `approval.resolved` | The CLI asks before an action; answer with `respond`. |
| `context.compacted` | The CLI replaced the conversation so far with a summary. `trigger` is `auto`, `manual` or `null`; `preTokens` and `postTokens` are the conversation's size before and after, or `null`. |
| `notice` | A warning from the CLI or the adapter. |
| `session.ended` | `closed`, `cancelled` (the `signal` aborted) or `crashed`, with the reason. |

### Usage and context size

`usage` on `turn.completed` has `inputTokens`, `outputTokens` and, when the CLI says, `cachedInputTokens`, `cacheCreationInputTokens` and `costUsd`. These add up every model call of the turn (Claude Code) or of the whole conversation (Codex), so they are larger than the conversation itself; `adapter.description.usage` says which, so a host can add turns up without a table per CLI.

Two optional fields say how full the model's context is:

- `contextTokens`: every input token of the turn's last model call, cached ones included. That is the size of the conversation now.
- `contextWindow`: the model's window, when the CLI reports it.

Claude Code reports both: each assistant message in its stream carries the usage of its own model call, and the result line names the model's window. `codex exec --json` reports only running sums, so for Codex both are absent. Show a size or a percentage only when the fields are there.

`context.compacted` comes from Claude Code's `system`/`compact_boundary` line. `codex exec --json` prints nothing when it compacts, so the Codex adapter never emits it.

## Adapters

| | `@harnessfn/core/claude-code` | `@harnessfn/core/codex` |
| --- | --- | --- |
| Process | One long-lived `claude -p` process with streaming JSON in both directions | One `codex exec --json` process per turn, then `codex exec resume` |
| Text | Streams in deltas | Whole messages only |
| Approvals | The host answers permission prompts | None: the sandbox decides |
| MCP servers | Per session (`mcpServers`) | Read from the Codex home; `mcpServers` is ignored with a notice |
| `permission: "edit"` | `--permission-mode acceptEdits`; other actions ask the host | `--sandbox workspace-write` |
| `permission: "read-only"` | `--permission-mode plan` | `--sandbox read-only` |
| Cancel a turn | Interrupt request; if it is not honoured in time, the process is stopped and the next message resumes the conversation | The turn's process group is stopped; the next message resumes the thread |
| Home (`home`) | `CLAUDE_CONFIG_DIR` | `CODEX_HOME` |
| Images | Sent inline, 10 MB each at most | Passed by path |
| Extra instructions (`appendSystemPrompt`) | `--append-system-prompt` | Placed before the first message of a new thread |

`home` chooses which sign-in and settings the CLI uses, so one machine can hold several accounts; `null` or leaving it out uses the CLI's default home. `probeAgent` reports, for a home, whether the CLI is installed, its version, whether that meets the adapter's floor, and whether it is signed in. It starts no model session.

`createClaudeCodeAdapter` and `createCodexAdapter` build adapters with other timings (the interrupt grace period and how long a process group gets to exit before it is killed).

Every adapter also describes itself in `adapter.description`: the name to show, the home variable and what the home holds, the executable, install, sign-in and update commands, models to offer, whether MCP servers are given per session or read from the home, what a resumed conversation keeps, the permission presets, the version floor, how usage is counted and an optional one-colour mark. A host that reads the description needs no table of its own per CLI. Where servers are read from the home, `adapter.homeMcp` gives the CLI's arguments for adding and listing them (Codex: `codex mcp add <name> -- <command>`).

## Choosing an execution API

| Host | Imports from `@harnessfn/core` | Who owns the process and the event stream? |
| --- | --- | --- |
| Interactive chat with multiple turns | Package root and `/claude-code` or `/codex` | The session adapter starts and stops the CLI. The host consumes session events and responds to approval requests. |
| Custom session adapter | Root, `/kit`, `/example` and `/testing` | The adapter controls its process. Test it with the conformance suite and a fake CLI. |
| Host with its own supervisor and journal | `/protocol` | The host launches, frames output, records ownership and reconciles exit. The protocol only transforms data. |
| Single turn with a host-provided process owner | `/owned` and `/protocol` | The host supplies a gated process and proves cleanup. The runner bounds the event queue and reports completion separately. |

Existing session callers can keep their imports and permission presets. A one-shot launch requires its own version check and explicit resume proof.

## One-shot CLI protocol

Hosts that supervise their own processes can opt into `@harnessfn/core/protocol`. It performs no I/O and leaves streaming sessions unchanged. Pass the executable’s raw `--version` output to `buildCliLaunch`. The one-shot ranges start at Codex 0.162.1 and Claude Code 2.1.296 and end before the next major. Use `cliEnvironment` for both the isolated login probe and launch. Require `parseLogin` to report `ownLogin` for an alternate home. Bind resume proof to the original session event, account, directory and permission.

Run the returned arguments without a shell. Prompts in argv are visible in process listings. Codex also supports stdin. The host enforces OS argument limits, owns teardown and protects native records. Feed stdout bytes to `createCliParser`, stop on parser failure and call `finish` with the actual exit. Completion requires a successful terminal record and clean exit. Hosts using `normalizeRecord` directly must cap each line at 1 MiB before decoding and enforce completion themselves.

## Owned one-shot turns

Import `startOwnedTurn` and `createCliQueue` from `@harnessfn/core/owned` to opt into bounded, single-reader events and strict one-shot completion. Supply a `ProcessOwner` that prepares a gated process, cleans up failed preparation and stops the whole tree. Persist its opaque proof and recheck permission in `persistAndCheck`. The owner must check cancellation at release, deliver stdin only after authorization and finish output before resolving `exited`. Windows requires an explicit owner that creates suspended processes and assigns them to a Job before release.

Leaving the event stream cancels the turn. Overflow preserves the accepted prefix. Always await the separate `result`, even without a reader. Keep exit details private. On `owner-unknown`, retain the proof and reserve the slot until the host reconciles ownership. Existing session factories are unchanged.

## Writing an adapter

`AgentKind` is an open string, so another CLI needs only an adapter: an object with a `kind`, `capabilities`, a `description`, `probe` and `start`. Nothing in this package has to change. `@harnessfn/core/kit` exports what the two built-in adapters are made of, and `src/example-adapter.ts` (`@harnessfn/core/example`) is a complete adapter for a made-up CLI in about 200 lines.

```ts
import {
  assertNoBypassArgs, buildAgentEnvironment, checkStartOptions, DEFAULT_STOP_TIMEOUT_MS, defineAgentAdapter, describeExit,
  parseJsonLine, probeCli, SessionCore, spawnAgentProcess,
} from "@harnessfn/core/kit";

const HOME_VARIABLE = "MYAGENT_HOME";
const CAPABILITIES = { approvals: false, streamingText: true, sessionMcpServers: true, presetChangeable: false };

export default defineAgentAdapter({
  kind: "my-agent", // a lower-case slug; not "claude-code" or "codex"
  capabilities: CAPABILITIES,
  description: {
    displayName: "My Agent", shortName: "Mine",
    home: { variable: HOME_VARIABLE, hint: "The folder My Agent keeps its settings and sign-in in." },
    executable: "myagent",
    commands: { install: "npm install -g myagent", signIn: "myagent login", update: null },
    models: [], mcp: "session", sessionKeeps: { model: true, permission: true }, permissions: ["edit", "read-only"],
    versionFloor: "1.0.0", usage: { cachedInInput: true, tokens: "turn", cost: "turn" },
  },
  probe: (options) => probeCli({
    options, defaultExecutable: "myagent", homeVariable: HOME_VARIABLE, versionFloor: "1.0.0", statusArgs: ["whoami"],
    readStatus: (output) => ({ signedIn: output.stdout.includes("signed in"), account: null }),
  }),
  start(options) {
    const checked = checkStartOptions(options, "myagent"); // throws before anything starts
    const env = buildAgentEnvironment({ homeVariable: HOME_VARIABLE, home: checked.home, envAllowlist: checked.envAllowlist });
    const core = new SessionCore();
    const args = ["run", "--json", ...(checked.permission === "read-only" ? ["--read-only"] : [])];
    assertNoBypassArgs(args);
    const child = spawnAgentProcess({
      command: checked.executable, args, cwd: checked.cwd, env, label: "My Agent", stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS,
      onLine(line) {
        const message = parseJsonLine(line);
        const turnId = core.turnId;
        if (message?.type === "ready") core.announce(String(message.session), null, null);
        else if (message?.type === "message" && turnId) core.emit({ type: "message.completed", turnId, messageId: String(message.id), text: String(message.text), final: true });
        else if (message?.type === "done" && turnId) core.endTurn("completed", null, null);
      },
    });
    void child.exited.then((exit) => { if (!core.closing) core.end("crashed", describeExit("My Agent", exit, child.stderrTail())); });
    const stopAll = () => child.stop();
    core.bindSignal(options.signal, stopAll);
    return {
      id: core.id, capabilities: CAPABILITIES, events: core.events, closed: core.closed,
      async send(message) {
        const turnId = core.beginTurn(); // rejects while a turn runs or after close
        await child.write(`${JSON.stringify({ type: "prompt", text: message.text })}\n`);
        return turnId;
      },
      async respond() { throw new Error("My Agent does not ask the host."); },
      async cancelTurn() { /* ask the CLI to stop, then: */ await core.turnSettled(); },
      close: () => core.close("closed", stopAll),
    };
  },
});
```

### The event contract

A host relies on these, whichever adapter is underneath:

- `send` resolves with a turn id once the CLI has the message, and rejects with `HARNESSFN_TURN_RUNNING` while a turn runs and `HARNESSFN_SESSION_CLOSED` after the session ended. Every turn gets `turn.started` and exactly one `turn.completed`, with the same id.
- `session.started` arrives no later than the end of the first turn, with a `resumeToken` that a new session takes as `resumeToken` to continue the conversation. A resumed session reports the token it was resumed with.
- Text arrives as `message.completed` (whole) and, where `capabilities.streamingText` is true, as `message.delta` events with the same `messageId` whose texts join to the whole message. `final` is true only for the turn's answer.
- A tool call is `tool.started`, then `tool.completed` with the same `toolCallId` and whether it succeeded.
- Where `capabilities.approvals` is true, `approval.requested` waits for `respond`, which is followed by `approval.resolved`; an approval is answered once. Where it is false, `respond` rejects.
- `cancelTurn` ends the running turn as `cancelled` and leaves the session able to take the next message.
- A turn the CLI could not finish ends as `failed` with an `error`. A CLI that dies ends the turn as `failed` and the stream with `session.ended` and reason `crashed`.
- `close` stops every process the session started, ends the stream with `session.ended` and reason `closed`, and can be called again.
- `home` reaches the CLI as its home variable, and nothing outside the allow list reaches its environment.
- No option, model name or argument may switch off the CLI's permission checks or sandbox: build arguments as a list and pass it to `assertNoBypassArgs`.

Optional, when the CLI has the signal: `context.compacted`, `notice`, and `contextTokens` and `contextWindow` in `usage`.

### Checking an adapter

`runAdapterConformance` runs an adapter through that contract against a scripted stand-in of its CLI and reports each check; `assertAdapterConformance` throws with the failures named. It starts no real CLI.

```ts
import { assertAdapterConformance, createFakeAgentCli } from "@harnessfn/core/testing";
import myAgent from "./my-agent.js";

await assertAdapterConformance(myAgent, {
  oldVersion: "myagent 0.9.0",
  createCli: (script) => createFakeAgentCli({ kind: "my-agent", script, protocol: { executable: "myagent", version: "myagent 1.0.0", source: MY_FAKE_CLI } }),
});
```

`protocol.source` is a short Node program that plays a script (`turns` of text, tool, approval, fail, crash and hang steps) in your CLI's own line format; the stand-ins for `claude`, `codex` and the example's `lineagent` in `src/testing.ts` are three of them.

## Safety model

- **No bypass, ever.** The adapters never pass a flag or mode that switches off permission checks or the sandbox, and `createAgentSession` throws `HARNESSFN_BYPASS_REFUSED` if an option would introduce one (for example as the model name, the resume token or an MCP server's arguments). There is no option that turns this off.
- **The environment is an allow list.** The CLI gets `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `TZ`, the proxy variables, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` and its home variable. Nothing else from the calling process reaches it: no API keys, and none of the variables that mark an enclosing agent session. Add names with `envAllowlist`.
- **Processes do not outlive the session.** Each CLI process leads its own process group. `close()`, cancelling a Codex turn and an aborted `signal` send SIGTERM to the whole group, then SIGKILL, and wait until the group is gone. When a CLI process exits by itself, whatever it left running in its group is stopped too.
- **Options are checked before anything starts.** `cwd`, `home` and attachment paths must be absolute; the model and resume token must be plain names that cannot be read as flags. Free text reaches the CLI on standard input, or joined to its own flag.

This package does not sandbox the agent itself: what the agent may do inside `cwd` is decided by the CLI's permission mode or sandbox, and by the person's own CLI settings in the chosen home.

## Limits

- macOS and Linux only. Starting a session or a probe on Windows throws `HARNESSFN_UNSUPPORTED_PLATFORM`.
- The permission preset is fixed for the life of a session. A Codex thread keeps the sandbox it was started with, so a `resumeToken` continues under the sandbox of the session that produced it, whatever `permission` says.
- Codex has no host approvals and no text deltas; check `session.capabilities` before offering either.
- Output of Claude Code sub-agents is not forwarded; the parent's tool result reports it.
- The version floor is reported by `probeAgent`, not enforced when a session starts.
- The CLIs' JSON output is not a stable interface. Unknown output is ignored rather than treated as an error, so a newer CLI may show less detail until its adapter is updated.

## Testing

`@harnessfn/core/testing` has a stand-in for both CLIs (and for the example adapter's), so code built on sessions can be tested with no network, sign-in or model:

```ts
import { createAgentSession } from "@harnessfn/core";
import { codex } from "@harnessfn/core/codex";
import { createFakeAgentCli } from "@harnessfn/core/testing";

const cli = createFakeAgentCli({ kind: "codex", script: { turns: [[{ tool: { name: "shell", input: { command: "ls" }, result: "notes.txt" } }, { text: "One file." }]] } });
const session = createAgentSession({ adapter: codex, cwd: cli.directory, permission: "read-only", executable: cli.executable });
// ... send, read events, assert ...
await session.close();
cli.cleanup();
```

A script can also ask for approval before a tool (Claude Code), fail a turn, crash, or hang until it is cancelled. `cli.invocations()` returns the arguments and environment of every start, and `cli.inputs()` what the CLI read.
