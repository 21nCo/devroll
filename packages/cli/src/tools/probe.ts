import type { MountedTools, ToolContext } from "../contracts.js";

export const mountTools: (context: ToolContext) => Promise<MountedTools> = async () => {
  throw new Error("Probe MCP tools are not available yet.");
};
