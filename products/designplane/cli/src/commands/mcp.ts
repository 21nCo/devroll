import { createDesignplaneToolHost } from "../tools.js";

const STOP_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * `designplane mcp`: serves the tools over stdio until the client closes stdin or a stop signal arrives. The server
 * starts whether or not a daemon runs; its tools report `daemon_unavailable` until one does.
 */
export async function runMcp(projectRoot: string, stdin: NodeJS.ReadableStream = process.stdin): Promise<number> {
  const server = await createDesignplaneToolHost(projectRoot).serveStdio();
  await new Promise<void>((done) => {
    const stop = () => {
      for (const signal of STOP_SIGNALS) process.off(signal, stop);
      stdin.off("end", stop);
      stdin.off("close", stop);
      done();
    };
    for (const signal of STOP_SIGNALS) process.once(signal, stop);
    // The client went away: end pending waits instead of keeping the process alive until they time out.
    stdin.once("end", stop);
    stdin.once("close", stop);
  });
  await server.close();
  return 0;
}
