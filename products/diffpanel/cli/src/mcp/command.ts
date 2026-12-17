import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { defaultDiffpanelHome } from "@diffpanel/storage";
import { createDiffpanelMcpServer } from "./server.js";

/** `diffpanel mcp`: serves MCP over stdio until the client closes stdin or a stop signal arrives. */
export async function runMcp(): Promise<void> {
  const mcp = createDiffpanelMcpServer({ home: defaultDiffpanelHome() });
  const transport = new StdioServerTransport();
  await new Promise<void>((done) => {
    const stop = () => {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, stop);
      process.stdin.off("end", stop);
      done();
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, stop);
    process.stdin.once("end", stop);
    transport.onclose = stop;
    void mcp.server.connect(transport).catch((error: unknown) => {
      process.stderr.write(`diffpanel mcp: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
      stop();
    });
  });
  await mcp.close();
}
