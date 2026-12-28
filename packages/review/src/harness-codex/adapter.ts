import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { safeRead, strictProviderSchema, structuredOutputValidator, unsupportedOutputSchema, omitOptionalNulls, validateHarnessPayload, redactJson, redactText, type HarnessAdapter, type HarnessCapabilities, type HarnessInput, type HarnessOutput, type JsonValue, type NormalizedRunEvent, type PreflightResult, type ReviewFnConfig } from "../core/index.js";
import { hostEnvironment, reviewHarnessExecutable, reviewSearchPath } from "../core/executable.js";
import { runProcessGroup, type CommandResult, type CommandRunner } from "../core/process.js";
import { newContainer, runContainer, type CodexContainerCleanupResult } from "./container.js";

export type { CommandResult, CommandRunner } from "../core/process.js";
export type { CodexContainerCleanupFailure, CodexContainerCleanupResult } from "./container.js";
export type CodexHarnessOutput = HarnessOutput & CodexContainerCleanupResult;
export type CodexPreflightResult = PreflightResult & CodexContainerCleanupResult;

const defaultRunner: CommandRunner = runProcessGroup;

export interface CodexHarnessOptions {
  executable?: string;
  runner?: CommandRunner;
  environment?: NodeJS.ProcessEnv;
  /** The repository under review. An absolute executable inside its checkout is refused. */
  repositoryRoot?: string;
}

export class CodexHarnessAdapter implements HarnessAdapter {
  public readonly capabilities: HarnessCapabilities = {
    id: "codex",
    version: "1",
    providers: ["openai"],
    authModes: ["api-key", "chatgpt", "action-proxy"],
    structuredOutput: true,
    observableEvents: true,
    usageMetrics: true,
    cancellation: true,
    toolControls: true,
    sandboxModes: ["read-only"],
  };
  private readonly runner: CommandRunner;
  private readonly executable: string;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly repositoryRoot: string | undefined;

  public constructor(options: CodexHarnessOptions = {}) {
    this.runner = options.runner ?? defaultRunner;
    this.executable = options.executable ?? "codex";
    this.environment = hostEnvironment(options.environment);
    this.repositoryRoot = options.repositoryRoot;
  }

  public async preflight(config: ReviewFnConfig, signal?: AbortSignal): Promise<CodexPreflightResult> {
    const searchPath = await this.searchPath();
    const diagnostics: PreflightResult["diagnostics"] = [];
    if (config.harness.adapter !== this.capabilities.id) diagnostics.push({ code: "REVIEWFN_HARNESS_MISMATCH", level: "error", message: `Configured harness ${config.harness.adapter} does not match codex.` });
    if (!this.capabilities.providers.includes(config.inference.provider)) diagnostics.push({ code: "REVIEWFN_PROVIDER_UNSUPPORTED", level: "error", message: `Provider ${config.inference.provider} is unsupported by this adapter.` });
    if (!this.capabilities.authModes.includes(config.inference.auth)) diagnostics.push({ code: "REVIEWFN_AUTH_UNSUPPORTED", level: "error", message: `Auth mode ${config.inference.auth} is unsupported by this adapter.` });
    if (config.harness.version !== "1") diagnostics.push({ code: "REVIEWFN_HARNESS_VERSION", level: "error", message: "Only Codex adapter contract version 1 is supported." });
    if (config.inference.model === "configured") diagnostics.push({ code: "REVIEWFN_MODEL_REQUIRED", level: "error", message: "Select an explicit model so provenance is reproducible." });
    if (config.inference.auth === "action-proxy" && this.runner === defaultRunner) {
      const image = await defaultRunner("docker", ["image", "inspect", "reviewfn-codex:0.154.0", "--format", "{{.Id}}"], { cwd: process.cwd(), env: { PATH: searchPath, HOME: this.environment.HOME }, timeoutMs: 10_000, maxOutputBytes: 64_000, signal }).catch(() => undefined);
      if (image?.code !== 0) diagnostics.push({ code: "REVIEWFN_HARNESS_IMAGE", level: "error", message: "Build the trusted reviewfn-codex:0.154.0 Docker image before PR review." });
    }
    if (config.inference.auth === "action-proxy") {
      try {
        const endpoint = new URL(this.environment.OPENAI_BASE_URL ?? this.environment.CODEX_API_BASE_URL ?? "");
        if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error("invalid endpoint");
      } catch { diagnostics.push({ code: "REVIEWFN_PROXY_UNSAFE", level: "error", message: "Proxy URL must be HTTP(S) without embedded credentials, query parameters or fragments." }); }
    }
    const credential = config.inference.credentialEnv;
    if (config.inference.auth === "api-key" && (!credential || !this.environment[credential])) diagnostics.push({ code: "REVIEWFN_CREDENTIAL_MISSING", level: "error", message: "API-key auth requires a populated credentialEnv available only to the harness process." });
    if (config.inference.auth === "api-key") diagnostics.push({ code: "REVIEWFN_API_KEY_LOCAL_TRUST", level: "warning", message: "Raw API-key CLI execution is for trusted local workspaces only; CI should use the official Codex Action proxy." });
    if (config.inference.auth === "action-proxy" && !this.environment.OPENAI_BASE_URL && !this.environment.CODEX_API_BASE_URL) diagnostics.push({ code: "REVIEWFN_PROXY_REQUIRED", level: "error", message: "action-proxy auth requires OPENAI_BASE_URL or CODEX_API_BASE_URL." });
    const container = config.inference.auth === "action-proxy" && this.runner === defaultRunner ? newContainer() : undefined;
    const options = { cwd: process.cwd(), env: container ? { PATH: searchPath, HOME: this.environment.HOME } : minimalEnvironment({ ...this.environment, PATH: searchPath }, config), timeoutMs: 10_000, maxOutputBytes: 64_000, signal };
    const command = async () => container
      ? await runContainer(container, defaultRunner, ["--rm", "--network=none", "--read-only", "--tmpfs=/tmp:rw,size=16777216,mode=1777", "reviewfn-codex:0.154.0", "--version"], options)
      : await this.runner(await this.executableFor(config, searchPath), ["--version"], options);
    const result = await command().catch((error) => ({ code: null, signal: null, stdout: "", stderr: error instanceof Error ? error.message : String(error), timedOut: false, canceled: false }));
    // Diagnostics carry redacted text only.
    const secrets = credential ? [this.environment[credential] ?? ""] : [];
    const version = { code: result.code, stdout: redactText(result.stdout, secrets), stderr: redactText(result.stderr, secrets) };
    if (version.code !== 0) diagnostics.push({ code: "REVIEWFN_CODEX_UNAVAILABLE", level: "error", message: `Codex executable is unavailable: ${version.stderr.trim() || `exit ${String(version.code)}`}.` });
    if (version.code === 0) this.capabilities.version = version.stdout.trim() || "unknown";
    return { ok: diagnostics.every((item) => item.level !== "error"), resolved: diagnostics.some((item) => item.level === "error") ? undefined : { provider: config.inference.provider, model: config.inference.model, auth: config.inference.auth, harnessVersion: version.stdout.trim() || "unknown" }, diagnostics, ...(container?.cleanup ? { cleanup: container.cleanup } : {}) };
  }

  public async run(input: HarnessInput): Promise<CodexHarnessOutput> {
    if (input.change.pullRequest !== undefined && input.configuration.inference.auth !== "action-proxy") {
      return emptyFailure("failed", "Direct credential authentication is forbidden for pull-request review because untrusted repository content could expose the credential. Use action-proxy authentication.");
    }
    const forbiddenInstructionChanges = input.change.changedPaths.filter((changed) => /(^|\/)(AGENTS(?:\.override)?\.md|\.codex\/|\.agents\/|\.claude\/)/i.test(changed));
    if (forbiddenInstructionChanges.length) return emptyFailure("failed", `Review target changes auto-loaded instruction/configuration paths: ${forbiddenInstructionChanges.join(", ")}. Trusted policy refuses inference.`);
    const container = input.change.pullRequest !== undefined && this.runner === defaultRunner ? newContainer() : undefined;
    let output: HarnessOutput;
    try {
      output = await this.review(input, container);
    } catch (error) {
      if (!container?.cleanup) throw error;
      const secret = this.environment[input.configuration.inference.credentialEnv ?? ""] ?? "";
      output = emptyFailure(input.signal?.aborted ? "canceled" : "failed", redactText(error instanceof Error ? error.message : String(error), [secret]));
    }
    return container?.cleanup ? { ...output, cleanup: container.cleanup } : output;
  }

  private async review(input: HarnessInput, container: ReturnType<typeof newContainer> | undefined): Promise<HarnessOutput> {
    const searchPath = await this.searchPath(input.workspace);
    // A caller-supplied output schema (for example the panel lens schema) replaces the 0.1 harness schema. It must compile as
    // given and lie inside the provider strict subset before inference. Codex receives its provider-strict form, where each
    // property its own object schema does not require is required and nullable, and the raw output is validated against
    // exactly that schema.
    let providerSchema: unknown;
    let validateProviderOutput: ((value: unknown) => string[]) | undefined;
    let validateCallerOutput: ((value: unknown) => string[]) | undefined;
    if (input.outputSchema) {
      let unsupported: string | undefined;
      try {
        validateCallerOutput = structuredOutputValidator(input.outputSchema);
        unsupported = unsupportedOutputSchema(input.outputSchema);
        if (!unsupported) {
          providerSchema = providerSchemaFor(input.outputSchema);
          validateProviderOutput = structuredOutputValidator(providerSchema as Record<string, unknown>);
        }
      } catch (error) { return emptyFailure("failed", `outputSchema is not a valid JSON Schema: ${error instanceof Error ? error.message : String(error)}`); }
      if (unsupported) return emptyFailure("failed", `outputSchema uses ${unsupported}, which the provider strict subset does not support.`);
    } else providerSchema = strictProviderSchema();
    const directory = await mkdtemp(path.join(tmpdir(), "reviewfn-codex-"));
    const schemaPath = path.join(directory, "schema.json");
    const outputPath = path.join(directory, "result.json");
    await writeFile(schemaPath, JSON.stringify(providerSchema, null, 2), { mode: 0o600 });
    const args = ["exec", "--ephemeral", "--json", "--sandbox", "read-only", "--ignore-user-config", "--ignore-rules", "-c", "project_doc_max_bytes=0", "-c", "project_doc_fallback_filenames=[]", "--output-schema", schemaPath, "--output-last-message", outputPath];
    if (input.configuration.inference.auth === "action-proxy") {
      const endpoint = this.environment.OPENAI_BASE_URL ?? this.environment.CODEX_API_BASE_URL!;
      args.push("-c", 'model_provider="reviewfn_proxy"', "-c", 'model_providers.reviewfn_proxy.name="ReviewFn inference proxy"', "-c", `model_providers.reviewfn_proxy.base_url=${JSON.stringify(endpoint)}`, "-c", 'model_providers.reviewfn_proxy.wire_api="responses"', "-c", "model_providers.reviewfn_proxy.requires_openai_auth=false");
    }
    if (input.configuration.inference.model !== "configured") args.push("--model", input.configuration.inference.model);
    args.push("-");
    try {
      const options = { cwd: input.workspace, env: container ? { PATH: searchPath, HOME: this.environment.HOME } : minimalEnvironment({ ...this.environment, PATH: searchPath }, input.configuration), timeoutMs: input.policy.limits.harnessTimeoutMs, maxOutputBytes: input.policy.limits.maxOutputBytes, signal: input.signal, stdin: input.prompt };
      let result: CommandResult;
      if (container) {
        if (input.configuration.harness.executable) throw new Error("Custom executables are forbidden for containerized PR review.");
        const inspected = await defaultRunner("docker", ["image", "inspect", "reviewfn-codex:0.154.0", "--format", "{{.Id}}"], { cwd: input.workspace, env: { PATH: searchPath, HOME: this.environment.HOME }, timeoutMs: 10_000, maxOutputBytes: 64_000, signal: input.signal });
        const imageId = inspected.stdout.trim();
        if (inspected.code !== 0 || !/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error("Trusted Codex image unavailable.");
        // The only writable host mount is an owned, fresh output directory. No token, home, Docker socket or host config is mounted.
        const endpoint = this.environment.OPENAI_BASE_URL ?? this.environment.CODEX_API_BASE_URL!;
        const runArgs = ["--interactive", "--rm", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=256", "--memory=1g", "--memory-swap=1g", "--cpus=2", "--user", `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, "--tmpfs=/tmp:rw,nosuid,nodev,size=134217728,mode=1777", "--mount", `type=bind,source=${path.resolve(input.workspace)},target=/workspace,readonly`, "--mount", `type=bind,source=${directory},target=${directory}`, "--workdir=/workspace", "--env", `OPENAI_BASE_URL=${endpoint}`, imageId, ...args];
        result = await runContainer(container, defaultRunner, runArgs, options);
      } else {
        result = await this.runner(await this.executableFor(input.configuration, searchPath, input.workspace), args, options);
      }
      const secrets = input.configuration.inference.credentialEnv ? [this.environment[input.configuration.inference.credentialEnv] ?? ""] : [];
      const stdout = redactText(result.stdout, secrets);
      const normalized = normalizeEvents(result.stdout);
      const events = redactJson(normalized.events, secrets);
      const stderr = redactText(result.stderr, secrets);
      if (result.canceled) return { ...emptyFailure("canceled", "Codex run was canceled."), events, transcript: `${stdout}\n${stderr}` };
      if (result.timedOut) return { ...emptyFailure("timed_out", "Codex run exceeded its configured bound."), events, transcript: `${stdout}\n${stderr}` };
      if (result.code !== 0) {
        const terminal = /quota|rate.?limit|usage.?limit/i.test(stderr) ? "quota_exhausted" as const : "failed" as const;
        return { ...emptyFailure(terminal, stderr.trim() || `Codex exited with ${String(result.code)}.`), events, transcript: `${stdout}\n${stderr}` };
      }
      let text: string;
      try { text = (await safeRead(outputPath, input.policy.limits.maxOutputBytes)).toString("utf8"); }
      catch { return { ...emptyFailure("malformed", "Structured output is missing, unsafe, or exceeds its byte budget."), events, transcript: `${stdout}\n${stderr}` }; }
      try {
        const provided = redactJson(JSON.parse(text), secrets);
        let parsed: Omit<HarnessOutput, "terminal" | "events" | "transcript">;
        if (validateProviderOutput && validateCallerOutput) {
          // No null is removed before this check: the provider-strict schema itself says which nulls are allowed. Output that
          // already satisfies the caller schema as given (optional properties omitted rather than null) is accepted as well.
          const errors = validateProviderOutput(provided);
          if (errors.length && validateCallerOutput(provided).length) throw new Error(errors.join("; "));
          // Lens output has no requirements or assessments; the normalized result must still be a 0.1 harness payload,
          // where a null is an absent value whatever the caller schema allowed.
          const fields = provided as Partial<typeof parsed>;
          parsed = omitOptionalNulls({ requirements: fields.requirements ?? [], assessments: fields.assessments ?? [], evidence: fields.evidence, findings: fields.findings, inspectedPaths: fields.inspectedPaths, uninspected: fields.uninspected }) as typeof parsed;
        } else parsed = omitOptionalNulls(provided) as typeof parsed;
        const errors = validateHarnessPayload(parsed);
        if (errors.length) throw new Error(errors.join("; "));
        return { terminal: "completed", requirements: parsed.requirements, assessments: parsed.assessments, evidence: parsed.evidence, findings: parsed.findings, inspectedPaths: parsed.inspectedPaths, uninspected: normalized.truncated ? [...parsed.uninspected, { scope: "harness-events", reason: "Normalized event retention limit reached; telemetry was truncated." }] : parsed.uninspected, events, transcript: `${stdout}\n${stderr}` };
      } catch (error) {
        return { ...emptyFailure("malformed", `Codex output was not valid structured JSON: ${error instanceof Error ? error.message : String(error)}`), events, transcript: `${stdout}\n${stderr}` };
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async executableFor(config: ReviewFnConfig, searchPath: string | undefined, workspace?: string): Promise<string> { return await reviewHarnessExecutable(config.harness.executable ?? this.executable, { repositoryRoot: this.repositoryRoot, workspace }, searchPath); }
  private async searchPath(workspace?: string): Promise<string | undefined> { return await reviewSearchPath(this.environment.PATH, { repositoryRoot: this.repositoryRoot, workspace }); }
}

const providerSchemas = new WeakMap<object, unknown>();
/** The provider-strict form of a caller schema, cached by object identity so its compiled validator is reused. */
function providerSchemaFor(schema: Readonly<Record<string, unknown>>): unknown {
  if (!providerSchemas.has(schema)) providerSchemas.set(schema, strictProviderSchema(schema));
  return providerSchemas.get(schema);
}

function minimalEnvironment(source: NodeJS.ProcessEnv, config: ReviewFnConfig): NodeJS.ProcessEnv {
  const allowed = ["PATH", "SystemRoot", "WINDIR", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TERM", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"];
  if (["chatgpt", "access-token"].includes(config.inference.auth)) allowed.push("HOME", "CODEX_HOME");
  if (config.inference.auth === "workload-identity") allowed.push("OPENAI_WORKLOAD_IDENTITY_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL");
  if (config.inference.auth === "action-proxy") allowed.push("OPENAI_BASE_URL", "CODEX_API_BASE_URL");
  if (config.inference.credentialEnv) allowed.push(config.inference.credentialEnv);
  const environment: NodeJS.ProcessEnv = Object.fromEntries(allowed.flatMap((key) => source[key] === undefined ? [] : [[key, source[key]]]));
  if (config.inference.auth === "api-key" && config.inference.credentialEnv) environment.CODEX_API_KEY = source[config.inference.credentialEnv];
  return environment;
}

function emptyFailure(terminal: HarnessOutput["terminal"], error: string): HarnessOutput {
  return { terminal, requirements: [], assessments: [], evidence: [], findings: [], inspectedPaths: [], uninspected: [{ scope: "review", reason: error }], events: [], error };
}

function normalizeEvents(jsonl: string): { events: NormalizedRunEvent[]; truncated: boolean } {
  const events: NormalizedRunEvent[] = [];
  for (const match of jsonl.matchAll(/[^\r\n]+/g)) {
    if (events.length >= 9_999) {
      events.push({ sequence: events.length, at: new Date().toISOString(), type: "warning", data: { message: "Normalized events truncated at the 10000-event retention limit." } });
      return { events, truncated: true };
    }
    const line = match[0];
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      const rawType = typeof raw.type === "string" ? raw.type : "unknown";
      const type: NormalizedRunEvent["type"] = raw.usage ? "usage" : rawType.includes("error") || rawType.includes("failed") ? "error" : rawType.includes("completed") ? "completed" : rawType.includes("started") && rawType.includes("item") ? "tool_started" : rawType === "turn.started" || rawType === "thread.started" ? "started" : rawType.includes("message") ? "message" : "warning";
      const data: Record<string, JsonValue> = {};
      // Content-bearing payloads belong only to the opt-in transcript artifact.
      if (raw.usage && typeof raw.usage === "object" && !Array.isArray(raw.usage)) {
        const usage: Record<string, JsonValue> = {};
        for (const key of ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens"]) {
          const value = (raw.usage as Record<string, unknown>)[key];
          if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) usage[key] = value;
        }
        data.usage = usage;
      }
      events.push({ sequence: events.length, at: new Date().toISOString(), type, data });
    } catch {
      events.push({ sequence: events.length, at: new Date().toISOString(), type: "warning", data: { message: "Unparseable Codex event was discarded." } });
    }
  }
  return { events, truncated: false };
}
