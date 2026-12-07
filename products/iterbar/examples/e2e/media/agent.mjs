// How the capture answers its comment as a coding agent: replies and status
// changes go either straight to a preview's daemon (a preview the caller runs)
// or through `iterbar mcp`, the MCP server agents use (a preview the capture
// runs itself, whose project root it knows).
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const agentName = "Iterbar media script";
const feedbackPath = (id) => `/feedback/${encodeURIComponent(id)}`;

// `send(path, payload)` posts to the preview's daemon.
export function daemonAgent(send) {
  return {
    reply: (id, text) => send(`${feedbackPath(id)}/replies`, { author: { kind: "agent", name: agentName }, text }),
    setStatus: (id, status) => send(`${feedbackPath(id)}/status`, { status }),
    close: async () => {},
  };
}

function iterbarCli() {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve("@iterbar/cli/package.json");
  return join(dirname(manifest), require(manifest).bin.iterbar);
}

// Connects to `iterbar mcp` for the project at `root`. The MCP server names
// the reply's author after this client.
export async function mcpAgent(root, signal) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [iterbarCli(), "mcp", "--root", root],
    stderr: "pipe",
  });
  const client = new Client({ name: agentName, version: "0.0.0" });
  try {
    await client.connect(transport, { signal, timeout: 15_000 });
  } catch (error) {
    await client.close();
    throw error;
  }
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 15_000 });
    if (result.isError) {
      const error = result.structuredContent?.error;
      throw new Error(`The MCP tool ${name} failed: ${error ? `${error.code}: ${error.message}` : JSON.stringify(result.content)}`);
    }
    return result.structuredContent;
  };
  return {
    reply: (id, text) => call("reply", { feedbackId: id, text }),
    setStatus: (id, status, expectedStatus) => call("set_status", { feedbackId: id, status, expectedStatus }),
    close: () => client.close(),
  };
}
