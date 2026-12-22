import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MAX_ASSET_BYTES } from "@diffpanel/storage";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TINY_PNGS } from "../testing/tiny-pngs.js";

// Spawns the built CLI and sends it a 16 MiB message, so it needs more than Vitest's 5s default.
const STDIO_TIMEOUT_MS = 60_000;

describe("diffpanel mcp over stdio", () => {
  let home: string;
  let client: Client;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-mcp-stdio-"));
    client = new Client({ name: "diffpanel-mcp-stdio-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve("dist/index.js"), "mcp"],
      env: { ...process.env as Record<string, string>, DIFFPANEL_HOME: home },
    }));
  }, STDIO_TIMEOUT_MS);

  afterEach(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });

  it("answers an over-limit batch with too_large and keeps the session", async () => {
    const base64 = Buffer.alloc(6 * 1024 * 1024).toString("base64");
    const refused = await client.callTool({
      name: "add_assets",
      arguments: { files: [{ name: "part-1.png", base64 }, { name: "part-2.png", base64 }] },
    });
    expect(refused).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "too_large", limit: { name: "maxBytes", max: MAX_ASSET_BYTES } } },
    });

    const added = await client.callTool({
      name: "add_assets",
      arguments: { files: [{ name: "tiny.png", base64: TINY_PNGS[0]!.toString("base64") }] },
    });
    expect(added.isError).toBeFalsy();
    expect(added.structuredContent).toMatchObject({ added: [{ name: "tiny.png", created: true }], failed: [] });
  }, STDIO_TIMEOUT_MS);
});
