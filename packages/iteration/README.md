# @devroll/iteration

Threads, chat and local agent sessions for Devroll tools. A product mounts it in its loopback daemon and gets
comment threads, a chat that drives the owner's local Claude Code or Codex, approvals, undo of the last agent turn,
and a registry of agent homes. Nothing in it knows about one product: Designplane uses it first, and Iterbar and
Diffpanel can mount it unchanged.

The package is private. Each product bundles it into its own published packages, as with `@devroll/local-daemon`.

## Entry points

| Import | Runs in | What it holds |
| -- | -- | -- |
| `@devroll/iteration` | browser and Node | The wire protocol: zod schemas and types for threads, messages, turns, agent homes, events, endpoints and error codes, plus the types of response bodies. |
| `@devroll/iteration/server` | Node | `createIterationService`: the thread store, the HTTP routes, agent sessions, approvals, claims, checkpoints and the agent-home registry. |
| `@devroll/iteration/client` | browser | `createIterationClient`: requests, state and live events over a transport. |
| `@devroll/iteration/ui` | browser | Custom elements in shadow DOM for the chat, the thread list, the agent picker and approvals. |

## Mounting it in a daemon

```ts
import { composeRoutes, startLocalDaemon } from "@devroll/local-daemon";
import { createEventHub } from "@devroll/local-daemon/events";
import { claudeCode } from "@devroll/harness/claude-code";
import { codex } from "@devroll/harness/codex";
import type { IterationEvent } from "@devroll/iteration";
import { createIterationService } from "@devroll/iteration/server";

const hub = createEventHub<IterationEvent>({ protocol: "product.v1", tokenProtocolPrefix: "product.token." });
const iteration = createIterationService({
  dataDirectory: join(projectRoot, ".product"),
  projectRoot,
  publish: hub.publish,
  adapters: { "claude-code": claudeCode, codex },
  mcpServers: () => ({ product: { command: "product", args: ["mcp"] } }),
  systemPrompt: () => "How this product wants its files changed.",
  checkpointRefPrefix: "refs/product/checkpoints/",
});

const daemon = await startLocalDaemon({
  name: "product",
  dataDirectory: join(projectRoot, ".product"),
  describe: (info) => info,
  readToken: (request) => request.headers.authorization?.replace(/^Bearer /, "") ?? null,
  routes: composeRoutes([productRoutes, iteration.routes]),
  upgrade: hub.upgrade,
  onClose: () => iteration.close(),
});
```

The routes mount under `/iteration` unless `prefix` says otherwise. `iteration.waitForThread(filter, timeoutMs,
signal)` tells code in the daemon when a thread waits for an agent, and `iteration.turns()` lists the turns running now.

## What the service does

- **Messages.** `postMessage` takes a multipart form: a `message` part of JSON and up to eight `screenshot` PNG
  parts. `clientMessageId` becomes the message id, so sending the same message again returns the first result.
- **Agents from outside.** A message with `runAgent: false` waits (`readAt: null`) until an agent has it. `POST /wait`
  sets the waiting messages aside for one agent and answers with them; `POST /threads/:id/read` confirms that they
  arrived, and only then does the message get its `readAt` and `readBy`. Without a confirmation within ten seconds, or
  when the connection breaks first, the messages go out again. So each one is handed over once, also with several
  agents and over a restart. An agent's `done` leaves a thread open while a message waits in it. `GET /outside-agents`
  says who listens: an agent counts while a wait is open and for 30 seconds after.
- **Who gets the messages.** `POST /defaults` with `{ "recipient": "outside" }` or `"built-in"` (the default), kept
  per project, decides for new threads. Each thread keeps its side in `recipient`: the one named in `createThread`, else
  the project's choice at that moment. A thread without it follows whoever answered in it last (`threadSide`), else the
  project's choice. In a thread of the agents outside the daemon refuses `runAgent: true` with `outside_agent_chosen`,
  and it hands them nothing from a thread of the built-in agent. A message with `moveTo: "built-in"` moves its one
  thread, and the built-in agent is told what was said there. In a project where nobody ever chose, threads have no
  side and each message's `runAgent` decides. The built-in agent never starts by itself.
- **Closing a thread.** `setStatus` with `author: "user"` closes a thread also while a message in it waits.
- **Agent turns.** A message with `runAgent: true` takes a checkpoint, starts the thread's session (or continues
  it, or resumes it by its token) and sends the text with a short context block and the screenshot paths. One
  turn runs per thread and at most `maxSessions` at once. Every step is published as `turn.updated` and
  `turn.delta` events; each message the agent finishes is appended to the thread.
- **Approvals.** A permission request from the agent sets the turn to `awaiting-approval` until
  `respondApproval` answers it.
- **Undo.** The project folder is recorded as a commit before each turn (`refs/devroll/checkpoints/<turnId>`) and
  again when the turn ends, however it ends (`refs/devroll/checkpoints/after/<turnId>`). Both are built with a
  temporary index, so the owner's index, stash and branches are untouched; the data directory and ignored files
  are left out. `undoTurn` touches only paths that differ between the two:
  - a path the agent's own edit tools account for, and that is still exactly as the turn left it goes back to how it was before the turn (content and mode
    restored, a file the turn made removed, a file it deleted made again, folders left empty removed);
  - a path that was changed again since, by the owner or by another thread, is left alone and reported;
  - nothing else in the project folder is touched, so other threads may keep working while one turn is undone.

  The response lists `restored` and `skipped` paths, and the thread gets a line that says the same, such as
  "Undid 3 files. Left 1 file alone because it changed since: src/x.svelte". A turn can be undone once. When
  every one of its files was skipped, nothing is undone (`undone: false`) and the turn stays undoable.

  Git cannot tell who wrote a file, so the daemon looks at a file when an edit tool reports it: before the tool
  writes and after. A path is the agent's when those edits explain all of its difference. Any other one (the
  owner's own edit, a file a shell command wrote, a file another turn may have written at the same time) is left
  alone and listed as `ambiguous`; an undo with `ambiguous: true` puts it back too, after the user was asked. What
  is written into a file in the moment the agent's tool writes it cannot be told apart. (What an undo itself writes
  while other turns run is taken out of their changes.)

  Undo never removes a file that Git ignored before the turn, and leaves a repository inside the project alone.
  A file it puts back is open to nobody who could not read it before the turn; when that was not recorded, only to
  its owner. A file whose bytes changed since is left alone, also when only its line endings did.

  A checkpoint left by an older version has no record of the turn's end: undoing it puts the whole
  project folder back, except that files made since stay, is refused while any turn runs, and answers `wholeFolder: true`. Outside a Git work tree
  turns still run and there is nothing to undo.
- **Session lines.** `thread.markers` holds the lines a conversation shows between its messages: `{ id, kind,
  text, createdAt, afterMessageId }`. They are not messages, so the newest message still says whose turn it is.
  `kind` is `compacted` (the agent's CLI summarised earlier parts of the conversation) or `agent-changed` (the
  owner changed the agent, model or permission mid-thread); a client shows `text` for a kind it does not know.
  `@devroll/harness` reports a compaction as `context.compacted`; `isCompactionNotice` in `server/usage.ts` is the
  fallback that reads it from the text of an `info` notice.
- **Usage.** `thread.session` is `{ model, turns, lastTurn, total, updatedAt }`: the model the CLI named when the
  session started, and the tokens and cost of the newest turn and of all the thread's turns. `inputTokens` counts
  cached tokens too. The figures are the CLI's own, summed over every model call of a turn, so they say how much
  a turn read, not how large the context is; no share of a context window is derived from them. A turn that
  reports nothing (a crash, most cancelled Codex turns) leaves the totals and sets `lastTurn` to null.
- **Changing the agent mid-thread.** A new model resumes the conversation in a new session. A new permission
  does the same for Claude Code; Codex keeps the sandbox a conversation began with, so it starts a new one.
  Another agent or agent home always starts a new one. Each home in `listAgentHomes` says which of the two its
  agent keeps (`sessionKeeps: { model, permission }`). When the conversation cannot go on, `handoffPending` is
  set and the next turn's prompt begins with the thread so far as text (`renderHandoff`: who said what, about
  which element, the files earlier turns changed; no images; at most 12,000 characters, with the opening and the
  newest messages kept and a line for what was left out). It is sent once: the flag is cleared when the agent has
  the message.
- **Claims.** An external agent takes a thread with a lease. While the lease lasts the built-in agent does not
  start on that thread, and no other agent can claim it.
- **Agent homes.** The owner's homes are kept per user in `~/.config/devroll/agents.json` (mode 0600), shared by
  every Devroll tool. The two default homes, `default-claude-code` and `default-codex`, are always listed and
  cannot be removed. Each home is reported with what its CLI says: version, sign-in state and account, cached for
  30 seconds. A turn is refused with `agent_unavailable` when the CLI is missing, too old or signed out.

- **Compaction and context size.** When the agent's CLI replaces the conversation with a summary, the adapter's
  `context.compacted` event leaves a "Context compacted" line in the thread (a notice that says so in words is
  still read, for adapters that have no event). When a turn's usage says how large the conversation is, the thread's
  `session` carries `contextTokens` and, when the CLI names it, `contextWindow`; both are absent or null for an
  agent that does not report them, and the UI then shows what the last turn read instead.

A thread's `resumeToken` and `usageBaseline` never leave the daemon: they are removed from every response and event.

## Agents and adapters

An agent kind is a lower-case slug (`claude-code`, `codex`, `my-agent`), and the service runs every kind it is given
an adapter for in `adapters`. Everything it and the UI say about a kind comes from the adapter's `description`
(`defineAgentAdapter` in `@devroll/harness`): its name, the variable that names its home, the commands to install,
sign in and update, suggested models, whether it takes MCP servers per session or from its home, and which changes
a session survives. `GET /agent-homes` answers with `agents`, one description per kind, beside `homes`; every kind
has a default home (`default-<kind>`). An adapter without a description (an older `@devroll/harness`) is described
from a built-in table for `claude-code` and `codex`. A stored home or thread whose kind has no adapter is kept and
listed as unavailable (`adapterLoaded: false`, with the reason in `error`); a turn on it is refused with
`agent_unavailable`.

### Adding an agent

1. Write the adapter with `defineAgentAdapter` from `@devroll/harness/kit`, following "Writing an adapter" in that
   package's README; `@devroll/harness/example` is a complete one. Check it with `runAdapterConformance` from
   `@devroll/harness/testing`.
2. Put it where your user account can import it: an absolute file path, or a package installed in
   `~/.config/devroll` (`npm install --prefix ~/.config/devroll my-agent-adapter`). The module's default export is
   the adapter, or a function that returns one.
3. Name it in `~/.config/devroll/adapters.json`:

   ```json
   { "adapters": ["my-agent-adapter", { "module": "/Users/you/adapters/other.mjs", "enabled": false }] }
   ```

4. Restart the daemon. It prints one line per entry: loaded, or skipped with the reason. `designplane agents` and
   `iterbar agents` print the same without starting a daemon.

`loadAgentAdapters` and `daemonAdapters` do the loading for a product's daemon; `homeMcpRegistration` registers the
product's MCP server in the homes of agents that read servers from their home, with the commands the adapter names.

**An adapter is code that runs inside the daemon with your user's rights.** It can read and change anything you
can. The adapters list, each module file and their ancestor folders must belong to you or root. Only their owners can
write them, except for sticky ancestor folders. The daemon rejects a link in place of the adapters list. It does not
check files that an adapter imports. Nothing in a project folder can add an adapter, no request to the daemon can,
and there is no endpoint that does. A kind that is already taken (the built-in two included) is refused, and one
bad entry never stops the others or the daemon. List only adapters you trust as you would trust any program you install.

## Store layout

```
<dataDirectory>/
  defaults.json                      the project's last agent choice
  threads/
    <threadId>/
      thread.json                    the thread, its messages and its resume token
      attachments/<attachmentId>.png screenshots attached to messages
```

Every file is replaced in one step (written beside the target, flushed, then renamed), and changes to one thread
run one at a time. A thread file that cannot be read is left out of the list and reported in its `corrupt` field.
The daemon is the only writer; the data directory belongs in the project's `.gitignore`.
