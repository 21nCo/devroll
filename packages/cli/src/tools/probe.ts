import { defaultStateDir, readWorkspaceConfiguration, untrustedConfiguration } from "@devroll/dev/config";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { McpFnObjectSchema, McpFnToolDefinition } from "@mcpfn/core";
import { createProbefnError, toErrorEnvelope, type ProbefnConfig } from "@devroll/probe/contracts";
import type { SessionManager } from "@devroll/probe/core";
import { ProbefnRuntime, type McpToolResponse, type RuntimeTransportContext, type ToolDefinition } from "@devroll/probe/mcp-server";
import { z } from "zod";
import type { MountedTools, ToolContext } from "../contracts.js";
import { pathValue, type ExecutorContext, type ToolResult } from "./executor.js";
import { loadIsolatedProbeConfig } from "./probe-config-loader.js";
import { workspacePath, WorkspacePathError } from "./workspace.js";

const defaultArtifactRoot = ".artifacts";
const defaultBaselineRoot = ".artifacts/baselines";

const openedSchemes: ReadonlySet<string> = new Set(["http:", "https:", "file:", "data:", "about:"]);

const metadata = {
  session_start: ["Start a configured browser session", false],
  session_stop: ["Stop a session and finalize evidence", false],
  auth_profile_save: ["Save session storage as an auth profile", false],
  page_open: ["Navigate the session browser", false],
  page_find: ["Locate a semantic page element", false],
  page_act: ["Perform a browser action", false],
  page_get_console: ["Read a bounded console event page", true],
  page_get_network: ["Read a bounded network event page", true],
  page_get_page_errors: ["Read a bounded page-error event page", true],
  page_get_layout_report: ["Read checkpoint layout evidence", true],
  page_design_audit: ["Run checkpoint design analysis", false],
  checkpoint_create: ["Capture page evidence", false],
  baseline_record: ["Save a visual baseline", false],
  baseline_compare: ["Compare a checkpoint and write diff artifacts", false],
  report_export: ["Write a session report", false],
  run_flow: ["Run a repository-relative browser flow", false],
} as const;

function invalidPath(error: unknown) {
  return error instanceof WorkspacePathError
    ? createProbefnError({ code: "E_CONFIG_INVALID", message: error.message })
    : error;
}

async function verifyFileUrl(cwd: string, value: string): Promise<string> {
  const url = URL.parse(value);
  // A flow step's address without a scheme is checked once it is resolved.
  if (url && !openedSchemes.has(url.protocol)) throw new WorkspacePathError(`Agent tools open http, https, file, data and about addresses, not ${url.protocol}`);
  if (url?.protocol !== "file:") return value;
  let filename: string;
  try { filename = fileURLToPath(url); }
  catch { throw new WorkspacePathError("File URL is not a valid workspace path."); }
  const canonical = await workspacePath(cwd, filename, "File URL", { kind: "file" });
  const verified = pathToFileURL(canonical);
  verified.search = url.search;
  verified.hash = url.hash;
  return verified.href;
}

async function validateConfigPaths(cwd: string, config: ProbefnConfig): Promise<void> {
  await workspacePath(cwd, config.artifactRoot, "artifactRoot", { kind: "directory", allowMissing: true });
  await workspacePath(cwd, config.baselineRoot, "baselineRoot", { kind: "directory", allowMissing: true });
  for (const server of Object.values(config.devServers)) {
    if (server.cwd !== undefined) {
      await workspacePath(cwd, server.cwd, "Dev server cwd", { kind: "directory", allowMissing: server.mode === "attach" });
    }
    if (server.url !== undefined) server.url = await verifyFileUrl(cwd, server.url);
  }
}

type CheckedConfig = { filename: string; config: ProbefnConfig };

export async function mountTools(context: ExecutorContext): Promise<MountedTools> {
  const { cwd, env = process.env } = context;
  const checkedConfig = new AsyncLocalStorage<CheckedConfig>();
  class WorkspaceProbeRuntime extends ProbefnRuntime {
    override async loadConfiguration(filename: string): Promise<ProbefnConfig> {
      const checked = checkedConfig.getStore();
      if (checked === undefined || checked.filename !== filename) {
        throw createProbefnError({ code: "E_CONFIG_INVALID", message: "Probe configuration was not verified for this request." });
      }
      return checked.config;
    }

    override async loadBrowserFlow(filename: string) {
      if (path.isAbsolute(filename) || filename.startsWith("..")) {
        throw invalidPath(new WorkspacePathError("Flow files must use repository-relative paths."));
      }
      try {
        const canonical = await workspacePath(cwd, filename, "Flow file", { kind: "file" });
        const flow = await super.loadBrowserFlow(path.relative(cwd, canonical));
        for (const step of flow.steps) {
          if (step.command === "page.open") step.url = await verifyFileUrl(cwd, step.url);
        }
        return flow;
      } catch (error) {
        throw invalidPath(error);
      }
    }

    override async verifyNavigationUrl(url: string) {
      try { return await verifyFileUrl(cwd, url); }
      catch (error) { throw invalidPath(error); }
    }

    override localFileCheck() {
      return (url: string) => verifyFileUrl(cwd, url);
    }

    protected override async verifyWorkspacePath({ filename, kind }: { filename: string; kind: "file" | "directory" }) {
      try { return await workspacePath(cwd, filename, "Session artifact", { kind, allowMissing: true }); }
      catch (error) { throw invalidPath(error); }
    }

    protected override async readSession(manager: SessionManager, sessionId: string) {
      await this.verifyWorkspacePath({ filename: manager.getStatePath(sessionId), kind: "file" });
      const session = await super.readSession(manager, sessionId);
      await this.verifyWorkspacePath({ filename: session.artifactRoot, kind: "directory" });
      for (const filename of Object.values(session.artifacts).flat()) {
        if (typeof filename === "string") await this.verifyWorkspacePath({ filename, kind: "file" });
      }
      if (session.resolvedUrl) await this.verifyNavigationUrl(session.resolvedUrl);
      return session;
    }
  }
  const runtime = new WorkspaceProbeRuntime(cwd, undefined, { env });
  const owner: RuntimeTransportContext = { closed: false };
  function withOwner(execute: () => Promise<McpToolResponse>): Promise<ToolResult> {
    // Probe's named envelope interfaces also satisfy MCP's structured JSON object shape.
    return runtime.withTransport(owner, execute) as unknown as Promise<ToolResult>;
  }

  function adapt(tool: ToolDefinition): McpFnToolDefinition<ToolContext> {
    const suffix = tool.name.slice("probefn_".length);
    if (!tool.name.startsWith("probefn_") || !Object.hasOwn(metadata, suffix)) {
      throw new Error(`Unexpected Probe tool ${tool.name}.`);
    }
    const [description, readOnlyHint] = metadata[suffix as keyof typeof metadata];
    return {
      name: `devroll_probe_${suffix}`,
      description,
      inputSchema: tool.inputSchema as unknown as McpFnObjectSchema,
      annotations: { readOnlyHint },
      handleInvalidArguments(args, _issues, _context, extra) {
        return withOwner(() => runtime.handleInvalidToolArguments(tool.name, args, extra.signal));
      },
      handler(args, _context, extra) {
        return withOwner(async () => {
          const signal = extra.signal;
          const parsed = tool.schema.safeParse(args);
          if (!parsed.success) return runtime.handleInvalidToolArguments(tool.name, args, signal);
          try {
            const data = parsed.data;
            if (typeof data.sessionId === "string" && suffix !== "session_start") {
              await workspacePath(cwd, runtime.sessionRoot(data.sessionId), "artifactRoot", { kind: "directory", allowMissing: true });
            }
            const verified = typeof data.url === "string"
              ? { ...args, url: await verifyFileUrl(cwd, data.url) }
              : args;
            if (typeof data.configPath === "string") {
              const { path: filename, digest } = await readWorkspaceConfiguration(cwd, data.configPath, "configPath");
              const message = await untrustedConfiguration(cwd, [{ path: filename, digest }], defaultStateDir(env));
              if (message) throw createProbefnError({ code: "E_CONFIG_UNTRUSTED", message });
              const config = await loadIsolatedProbeConfig(cwd, filename, digest, env, signal);
              await validateConfigPaths(cwd, config);
              signal.throwIfAborted();
              return checkedConfig.run({ filename: data.configPath, config }, () => runtime.callTool(tool.name, verified, signal));
            }
            if (suffix === "baseline_record" || suffix === "baseline_compare") {
              await workspacePath(cwd, defaultBaselineRoot, "baselineRoot", { kind: "directory", allowMissing: true });
            }
            signal.throwIfAborted();
            return runtime.callTool(tool.name, verified, signal);
          } catch (error) {
            return runtime.toToolResult(toErrorEnvelope(invalidPath(error)));
          }
        });
      },
    };
  }

  const sessionListInput = z.strictObject({ artifactRoot: pathValue.optional() });
  const invalidSessionList = () => runtime.toToolResult(toErrorEnvelope(createProbefnError({
    code: "E_MCP_INVALID_ARGS", message: "Invalid MCP tool arguments.",
  })));
  const sessionList: McpFnToolDefinition<ToolContext> = {
    name: "devroll_probe_session_list",
    description: "List persisted sessions",
    inputSchema: { type: "object", properties: { artifactRoot: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handleInvalidArguments(_args, _issues, _context, { signal }) {
      return withOwner(async () => {
        signal.throwIfAborted();
        return invalidSessionList();
      });
    },
    handler(args, _context, { signal }) {
      return withOwner(async () => {
        const parsed = sessionListInput.safeParse(args);
        if (!parsed.success) return invalidSessionList();
        try {
          const artifactRoot = await workspacePath(cwd, parsed.data.artifactRoot ?? defaultArtifactRoot, "artifactRoot", {
            kind: "directory", allowMissing: true,
          });
          signal.throwIfAborted();
          const { listSessions } = await import("@devroll/probe/core");
          const listed = await listSessions({ repoRoot: cwd, artifactRoot });
          if (listed.ok) {
            const root = path.relative(cwd, artifactRoot).split(path.sep).join("/") || ".";
            for (const { sessionId } of listed.data.sessions) {
              const owned = runtime.bindListedSession(sessionId, root);
              if (owned !== undefined) listed.warnings.push(`Session ${sessionId} is running from ${owned}: tools act on that one, not on the session in ${root}.`);
            }
          }
          return runtime.toToolResult(listed);
        } catch (error) {
          return runtime.toToolResult(toErrorEnvelope(invalidPath(error)));
        }
      });
    },
  };

  const tools = runtime.listTools().map(adapt);
  if (tools.length !== Object.keys(metadata).length) throw new Error("Probe tool definitions are incomplete.");
  return { set: { name: "probe", tools: [sessionList, ...tools] }, close: () => runtime.closeTransport(owner) };
}
