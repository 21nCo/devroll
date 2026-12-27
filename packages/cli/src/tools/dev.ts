import type { MountedTools, ToolContext } from "../contracts.js";

export const mountTools: (context: ToolContext) => Promise<MountedTools> = async () => {
  throw new Error("Dev MCP tools are not available yet.");
};
