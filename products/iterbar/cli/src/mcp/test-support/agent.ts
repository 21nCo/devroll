import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect } from "vitest";
import { startDaemon, type RunningDaemon, type StartDaemonOptions } from "../../daemon/index.js";
import { temporaryProject } from "../../store/test-support/helpers.js";
import { createIterbarMcpServer } from "../server.js";

/** How an agent's MCP client names itself. */
export interface ClientIdentity {
  readonly name: string;
  readonly version: string;
}

export interface McpProject {
  /** The current test's project root. */
  readonly root: string;
  /** Errors a daemon or MCP server reported; a test that expects one takes it out, and any left fails the test. */
  readonly unexpected: unknown[];
  /** Adds a step to run after the test; the steps run in reverse order. */
  onClose(step: () => unknown): void;
  startDaemon(options?: Omit<StartDaemonOptions, "projectRoot" | "onError">): Promise<RunningDaemon>;
  /**
   * An agent: the official SDK client, in process, connected to the Iterbar MCP server for the test project. It gives
   * the file's client name unless `identity` names another.
   */
  connectAgent(identity?: ClientIdentity): Promise<Client>;
}

/** Gives every test of the calling file a fresh project, and closes everything the test opened after it. */
export function useMcpProject(clientInfo: ClientIdentity): McpProject {
  let root: string;
  let teardown: (() => unknown)[] = [];
  const unexpected: unknown[] = [];
  const onError = (error: unknown) => unexpected.push(error);

  beforeEach(async () => {
    const project = await temporaryProject();
    root = project.root;
    teardown = [project.cleanup];
  });

  afterEach(async () => {
    for (const step of teardown.reverse()) await step();
    expect(unexpected.splice(0)).toEqual([]);
  });

  return {
    get root() {
      return root;
    },
    unexpected,
    onClose: (step) => void teardown.push(step),
    async startDaemon(options = {}) {
      const daemon = await startDaemon({ ...options, projectRoot: root, onError });
      teardown.push(() => daemon.close());
      return daemon;
    },
    async connectAgent(identity = clientInfo) {
      const mcp = createIterbarMcpServer({ projectRoot: root, onError });
      teardown.push(() => mcp.close());
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await mcp.server.connect(serverTransport);
      const client = new Client(identity);
      await client.connect(clientTransport);
      teardown.push(() => client.close());
      return client;
    },
  };
}
