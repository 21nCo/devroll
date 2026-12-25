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
| `turn.started`, `turn.completed` | One `send`. `status` is `completed`, `cancelled` or `failed`; `usage` holds token counts and, for Claude Code, the cost the CLI reports. |
| `message.delta`, `message.completed` | Assistant text. `final` marks the turn's answer, as opposed to commentary between tool calls. |
| `tool.started`, `tool.completed` | A tool call with a one-line summary, and whether it succeeded. |
| `approval.requested`, `approval.resolved` | The CLI asks before an action; answer with `respond`. |
| `notice` | A warning from the CLI or the adapter. |
| `session.ended` | `closed`, `cancelled` (the `signal` aborted) or `crashed`, with the reason. |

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

`@harnessfn/core/testing` has a stand-in for both CLIs, so code built on sessions can be tested with no network, sign-in or model:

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
