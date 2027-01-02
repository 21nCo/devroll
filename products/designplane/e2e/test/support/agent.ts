import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defineAgentAdapter, HarnessError, type AgentAdapter, type AgentUserMessage } from "@devroll/harness";
import { SessionCore } from "@devroll/harness/kit";

const CAPABILITIES = { approvals: false, streamingText: true, sessionMcpServers: true, presetChangeable: true };

/**
 * An agent that starts no program: every message makes it write `contents` to `file`, reported as an edit tool does,
 * once `ready` resolves. `heard` gets each message as the agent does. Another tool starts as each of `more` resolves.
 */
export function writingAgent({ kind, file, contents, ready, heard, more = [] }: { kind: string; file: string; contents: string; ready: Promise<void>; heard?: (message: AgentUserMessage) => void; more?: readonly Promise<void>[] }): AgentAdapter {
  return defineAgentAdapter({
    kind,
    capabilities: CAPABILITIES,
    start(options) {
      const core = new SessionCore();
      async function run(turnId: string): Promise<void> {
        core.announce(core.id, "test-model", "1.0.0");
        const toolCallId = "write";
        core.emit({ type: "tool.started", turnId, toolCallId, name: "Edit", summary: file });
        for (const [index, next] of more.entries()) {
          await next;
          core.emit({ type: "tool.started", turnId, toolCallId: `more-${index}`, name: "Edit", summary: file });
        }
        await ready;
        await writeFile(join(options.cwd, file), contents);
        core.emit({ type: "tool.completed", turnId, toolCallId, ok: true, summary: file });
        core.emit({ type: "message.completed", turnId, messageId: "answer", text: "The page is changed.", final: true });
        core.endTurn("completed", null, null);
      }
      return {
        id: core.id,
        capabilities: CAPABILITIES,
        events: core.events,
        closed: core.closed,
        send: async (message) => {
          heard?.(message);
          const turnId = core.beginTurn();
          void run(turnId).catch((error: unknown) => core.endTurn("failed", null, String(error)));
          return turnId;
        },
        respond: async () => {
          throw new HarnessError("HARNESSFN_UNKNOWN_APPROVAL", "Nothing waits for an answer.");
        },
        cancelTurn: () => core.turnSettled(),
        close: () => core.close("closed", async () => undefined),
      };
    },
    description: {
      displayName: "Writing agent",
      shortName: "Writer",
      home: { variable: "WRITING_AGENT_HOME", hint: "Not used." },
      executable: "writing-agent",
      commands: { install: null, signIn: null, update: null },
      models: [{ id: "test-model", label: "Test" }],
      mcp: "session",
      sessionKeeps: { model: true, permission: true },
      permissions: ["edit", "read-only"],
      versionFloor: "1.0.0",
      usage: { cachedInInput: true, tokens: "turn", cost: "turn" },
      mark: { viewBox: "0 0 24 24", path: "M4 6h16v2H4z" },
    },
    probe: async () => ({ installed: true, version: "1.0.0", meetsVersionFloor: true, signedIn: true, account: null, error: null }),
  });
}
