import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdir, writeFile, mkdtemp, symlink, rm } from "node:fs/promises";
import { ProcessCleanupError } from "@devroll/harness";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, DEFAULT_POLICY, type HarnessInput } from "../../src/core/index.js";
import { CodexHarnessAdapter, type CommandResult, type CommandRunner } from "../../src/harness-codex/index.js";

const docker = vi.hoisted(() => vi.fn<CommandRunner>());
vi.mock("../../src/core/process.js", () => ({ runProcessGroup: docker }));

const baseInput: HarnessInput = {
  runId: "run", workspace: ".",
  change: { repositoryId: "repo", host: "local", targetBranch: "main", baseCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "a".repeat(40), diffDigest: "c".repeat(64), changedPaths: ["src/index.ts"], capturedAt: "2026-01-01T00:00:00.000Z" },
  context: { version: 1, sources: [], selection: { candidates: [], selected: [], rule: "none" }, limits: { maxSources: 1, maxBytes: 1, maxDepth: 1 }, incompleteReasons: [], digest: "d".repeat(64) },
  policy: DEFAULT_POLICY,
  configuration: { ...DEFAULT_CONFIG, inference: { provider: "openai", model: "gpt-5.6-sol", auth: "chatgpt" } },
  testReceipts: [], prompt: "review",
};

describe("CodexHarnessAdapter", () => {
  it("normalizes JSONL and structured output", async () => {
    const runner: CommandRunner = async (_command, args) => {
      if (args[0] === "--version") return { code: 0, signal: null, stdout: "codex 1.0", stderr: "", timedOut: false, canceled: false };
      const output = args[args.indexOf("--output-last-message") + 1];
      await writeFile(output, JSON.stringify({ requirements: [], assessments: [], evidence: [], findings: [], inspectedPaths: [], uninspected: [] }));
      return { code: 0, signal: null, stdout: '{"type":"turn.started"}\n{"type":"turn.completed","usage":{"input_tokens":1}}\n', stderr: "", timedOut: false, canceled: false };
    };
    const adapter = new CodexHarnessAdapter({ runner, environment: { PATH: process.env.PATH } });
    expect((await adapter.preflight(baseInput.configuration)).ok).toBe(true);
    const output = await adapter.run(baseInput);
    expect(output.terminal).toBe("completed");
    expect(output.events).toHaveLength(2);
    expect(output.events[1].type).toBe("usage");
  });
  it("refuses a relative executable and never searches PATH in the checkout", async () => {
    const paths: Array<string | undefined> = [];
    const runner: CommandRunner = async (_command, _args, options) => {
      paths.push(options.env?.PATH);
      return { code: 1, signal: null, stdout: "", stderr: "test failure", timedOut: false, canceled: false };
    };
    const outside = path.join(tmpdir(), "test-bin");
    const adapter = new CodexHarnessAdapter({ runner, environment: { PATH: ["tools", "", path.resolve("test-bin"), outside, "."].join(path.delimiter) } });
    const relative = { ...baseInput.configuration, harness: { ...baseInput.configuration.harness, executable: "./tools/agent" } };
    const result = await adapter.preflight(relative);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.diagnostics)).toContain("never a relative path");
    await adapter.run({ ...baseInput, configuration: relative }).then((output) => expect(output.error).toContain("never a relative path"),
      (error) => expect(String(error)).toContain("never a relative path"));
    expect(paths).toEqual([]);
    await adapter.preflight(baseInput.configuration);
    await adapter.run(baseInput);
    expect(paths.length).toBeGreaterThan(1);
    expect(new Set(paths)).toEqual(new Set([outside]));
  });
  it("fails before inference when PR changes auto-loaded instructions", async () => {
    let invoked = false;
    const adapter = new CodexHarnessAdapter({ runner: async () => { invoked = true; return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, canceled: false }; } });
    const output = await adapter.run({ ...baseInput, change: { ...baseInput.change, changedPaths: ["AGENTS.md"] } });
    expect(output.terminal).toBe("failed");
    expect(invoked).toBe(false);
  });
  it("never exposes a raw API key to pull-request review", async () => {
    let invoked = false;
    const adapter = new CodexHarnessAdapter({ runner: async () => { invoked = true; return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, canceled: false }; }, environment: { CODEX_API_KEY: "secret" } });
    const output = await adapter.run({ ...baseInput, change: { ...baseInput.change, pullRequest: 7 }, configuration: { ...baseInput.configuration, inference: { provider: "openai", model: "gpt-5.6-sol", auth: "api-key", credentialEnv: "CODEX_API_KEY" } } });
    expect(output.terminal).toBe("failed");
    expect(output.error).toMatch(/forbidden/);
    expect(invoked).toBe(false);
  });
  it("fails proxy preflight when no credential-isolating endpoint is configured", async () => {
    const adapter = new CodexHarnessAdapter({ runner: async () => ({ code: 0, signal: null, stdout: "codex 1.0", stderr: "", timedOut: false, canceled: false }), environment: { PATH: process.env.PATH } });
    const result = await adapter.preflight({ ...baseInput.configuration, inference: { provider: "openai", model: "gpt-5.6-sol", auth: "action-proxy" } });
    expect(result.diagnostics.map((item) => item.code)).toContain("REVIEWFN_PROXY_REQUIRED");
  });
  it("reports quota and timeout as non-completed terminals", async () => {
    const quota = new CodexHarnessAdapter({ runner: async () => ({ code: 1, signal: null, stdout: "", stderr: "quota exhausted", timedOut: false, canceled: false }) });
    expect((await quota.run(baseInput)).terminal).toBe("quota_exhausted");
    const timeout = new CodexHarnessAdapter({ runner: async () => ({ code: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: true, canceled: false }) });
    expect((await timeout.run(baseInput)).terminal).toBe("timed_out");
  });
});
it("rejects invalid schema and redacts custom credential values on malformed and failed terminal paths", async () => {
  for (const code of [0, 1]) {
    const adapter = new CodexHarnessAdapter({ environment: { REVIEW_AUTH: "private-custom-value" }, runner: async (_command, args) => {
      await writeFile(args[args.indexOf("--output-last-message") + 1], JSON.stringify({ requirements: [], assessments: [], evidence: [], inspectedPaths: [], uninspected: [] }));
      return { code, signal: null, stdout: 'private-custom-value', stderr: 'private-custom-value', timedOut: false, canceled: false };
    } });
    const result = await adapter.run({ ...baseInput, configuration: { ...baseInput.configuration, inference: { provider: "openai", model: "test", auth: "api-key", credentialEnv: "REVIEW_AUTH" } } });
    expect(result.terminal).toBe(code ? "failed" : "malformed"); expect(JSON.stringify(result)).not.toContain("private-custom-value");
  }
});
it("blocks override instructions before invoking the model", async () => {
  let invoked = false; const adapter = new CodexHarnessAdapter({ runner: async () => { invoked = true; throw new Error("unexpected"); } });
  expect((await adapter.run({ ...baseInput, change: { ...baseInput.change, changedPaths: ["nested/AGENTS.override.md"] } })).terminal).toBe("failed"); expect(invoked).toBe(false);
});

it("maps the configured API credential to Codex while excluding publication credentials", async () => {
  let environment: NodeJS.ProcessEnv = {};
  const adapter = new CodexHarnessAdapter({ environment: { REVIEW_AUTH: "custom-private-key", GITHUB_TOKEN: "publication-private-key", PATH: process.env.PATH }, runner: async (_command, _args, options) => { environment = options.env; return { code: 0, signal: null, stdout: "codex-cli 0.154.0", stderr: "", timedOut: false, canceled: false }; } });
  await adapter.preflight({ ...baseInput.configuration, inference: { provider: "openai", model: "gpt-5.6-sol", auth: "api-key", credentialEnv: "REVIEW_AUTH" } });
  expect(environment.CODEX_API_KEY).toBe("custom-private-key"); expect(environment.GITHUB_TOKEN).toBeUndefined();
});

it("refuses an absolute executable inside the checkout under review, also through a link", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "reviewfn-codex-checkout-"));
  try {
    const checkout = path.join(directory, "checkout");
    await mkdir(path.join(checkout, "packages"), { recursive: true });
    await writeFile(path.join(checkout, ".git"), "gitdir: elsewhere\n");
    const inside = path.join(checkout, "agent");
    const installed = path.join(directory, "agent");
    const link = path.join(directory, "linked-agent");
    await writeFile(inside, ""); await writeFile(installed, ""); await symlink(inside, link);
    const commands: string[] = [];
    const runner: CommandRunner = async (command) => { commands.push(command); return { code: 1, signal: null, stdout: "", stderr: "test failure", timedOut: false, canceled: false }; };
    const run = (executable: string) => new CodexHarnessAdapter({ runner, environment: { PATH: process.env.PATH } })
      .run({ ...baseInput, workspace: path.join(checkout, "packages"), configuration: { ...baseInput.configuration, harness: { ...baseInput.configuration.harness, executable } } })
      .then(output => output.error, (error: Error) => error.message);
    for (const executable of [inside, link]) expect(await run(executable)).toContain("inside the repository under review");
    expect(commands).toEqual([]);
    await run(installed);
    expect(commands).toEqual([installed]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("hides the API credential in what a failed or successful version check reports", async () => {
  const credential = ["test", "review", "credential"].join("-");
  const configuration = { ...baseInput.configuration, inference: { provider: "openai", model: "gpt-5.6-sol", auth: "api-key" as const, credentialEnv: "REVIEW_AUTH" } };
  const check = (runner: CommandRunner) => new CodexHarnessAdapter({ environment: { REVIEW_AUTH: credential, PATH: process.env.PATH }, runner }).preflight(configuration);
  const reply = (code: number, stdout: string, stderr: string): CommandRunner => async () => ({ code, signal: null, stdout, stderr, timedOut: false, canceled: false });
  const failed = await check(reply(1, "", `cannot use ${credential} here`));
  const thrown = await check(async () => { throw new Error(`launch failed with ${credential}`); });
  const succeeded = await check(reply(0, `codex-cli 0.154.0 ${credential}`, ""));
  expect(failed.diagnostics).toContainEqual(expect.objectContaining({ code: "REVIEWFN_CODEX_UNAVAILABLE", message: expect.stringMatching(/cannot use .* here/) }));
  expect(thrown.ok).toBe(false);
  expect(succeeded).toMatchObject({ ok: true, resolved: { harnessVersion: expect.stringContaining("codex-cli 0.154.0") } });
  expect(JSON.stringify([failed, thrown, succeeded])).not.toContain(credential);
});

it.skipIf(process.platform === "win32")("rejects a runner output symlink without reading its external target", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "reviewfn-external-output-"));
  try {
    const target = path.join(directory, "external.json");
    await writeFile(target, JSON.stringify({ requirements: [], assessments: [], evidence: [], findings: [], inspectedPaths: [], uninspected: [] }));
    const adapter = new CodexHarnessAdapter({ runner: async (_command, args) => {
      await symlink(target, args[args.indexOf("--output-last-message") + 1]);
      return { code: 0, signal: null, stdout: '{"type":"turn.started"}\n', stderr: "", timedOut: false, canceled: false };
    } });
    const result = await adapter.run(baseInput);
    expect(result.terminal).toBe("malformed");
    expect(result.events).toHaveLength(1);
    expect(result.error).not.toContain(target);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it.skipIf(process.platform === "win32")("rejects a runner output FIFO without waiting for a writer", async () => {
  const adapter = new CodexHarnessAdapter({ runner: async (_command, args) => {
    await promisify(execFile)("mkfifo", [args[args.indexOf("--output-last-message") + 1]]);
    return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, canceled: false };
  } });
  expect((await adapter.run(baseInput)).terminal).toBe("malformed");
});


it("keeps transcript content out of retained normalized telemetry", async () => {
  const content = "private-conversation-sentinel";
  const adapter = new CodexHarnessAdapter({ runner: async (_command, args) => {
    await writeFile(args[args.indexOf("--output-last-message") + 1], JSON.stringify({ requirements: [], assessments: [], evidence: [], findings: [], inspectedPaths: [], uninspected: [] }));
    const events = [
      { type: "item.completed", item: { type: "agent_message", text: content } },
      { type: "item.started", item: { type: "reasoning", text: content } },
      { type: "item.completed", item: { type: "command_execution", aggregated_output: content } },
      { type: "turn.completed", usage: { input_tokens: 3, cached_input_tokens: 2, cache_write_input_tokens: 4, output_tokens: 1, reasoning_output_tokens: 5, text: content } },
    ];
    return { code: 0, signal: null, stdout: events.map(event => JSON.stringify(event)).join("\n"), stderr: "", timedOut: false, canceled: false };
  } });
  const output = await adapter.run(baseInput);
  expect(output.terminal).toBe("completed");
  expect(output.transcript).toContain(content);
  expect(JSON.stringify(output.events)).not.toContain(content);
  expect(output.events.at(-1)?.data.usage).toEqual({ input_tokens: 3, cached_input_tokens: 2, cache_write_input_tokens: 4, output_tokens: 1, reasoning_output_tokens: 5 });
});


it.each([false, true])("bounds normalized event expansion on timeout=%s", async timedOut => {
  const adapter = new CodexHarnessAdapter({ runner: async (_command, args) => {
    await writeFile(args[args.indexOf("--output-last-message") + 1], JSON.stringify({ requirements: [], assessments: [], evidence: [], findings: [], inspectedPaths: [], uninspected: [] }));
    return { code: timedOut ? null : 0, signal: null, stdout: "{}\n".repeat(400_000), stderr: "", timedOut, canceled: false };
  } });
  const output = await adapter.run(baseInput);
  expect(output.terminal).toBe(timedOut ? "timed_out" : "completed");
  expect(output.events.length).toBeLessThanOrEqual(10_000);
  expect(Buffer.byteLength(JSON.stringify(output.events, null, 2))).toBeLessThan(32 * 1024 * 1024);
  expect(JSON.stringify(output.events.at(-1))).toMatch(/truncated/);
  if (!timedOut) expect(output.uninspected.some(item => item.scope === "harness-events")).toBe(true);
}, 30_000);

describe("Codex review container cleanup", () => {
  const containerId = "c".repeat(64);
  const imageId = `sha256:${"a".repeat(64)}`;
  const input: HarnessInput = {
    ...baseInput,
    change: { ...baseInput.change, pullRequest: 7 },
    configuration: { ...baseInput.configuration, inference: { ...baseInput.configuration.inference, auth: "action-proxy" } },
  };
  const ok: CommandResult = { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, canceled: false };
  const nonzero = { ...ok, code: 1 };
  const adapter = (runner?: CommandRunner) => new CodexHarnessAdapter({ runner, environment: { OPENAI_BASE_URL: "https://proxy.example.test" } });

  function fakeDocker({ listed = "owned", removed = "success", absentAfter = true, rejectedRun = false, cancel }: {
    listed?: string;
    removed?: string;
    absentAfter?: boolean;
    rejectedRun?: boolean;
    cancel?: AbortController;
  } = {}) {
    let name = "";
    docker.mockReset();
    docker.mockImplementation(async (command, args, options) => {
      expect(command).toBe("docker");
      if (args[0] === "image") return { ...ok, stdout: `${imageId}\n` };
      if (args[0] === "run") {
        name = args[args.indexOf("--name") + 1];
        expect(name).toMatch(/^reviewfn-harness-/);
        if (rejectedRun) throw new Error("test runner interrupted");
        if (cancel) {
          cancel.abort();
          return { ...ok, code: null, canceled: true };
        }
        if (args.includes("--version")) return { ...ok, stdout: "codex-cli 0.154.0\n" };
        expect(args).toContain(imageId);
        const output = args[args.indexOf("--output-last-message") + 1];
        await writeFile(output, JSON.stringify({ requirements: [], assessments: [], evidence: [], findings: [], inspectedPaths: [], uninspected: [] }));
        return ok;
      }
      expect(options.signal).toBeUndefined();
      expect(options.stdin).toBeUndefined();
      if (args[0] === "rm") {
        expect(args).toEqual(["rm", "--force", containerId]);
        if (removed === "process-cleanup") throw new ProcessCleanupError("Fixture cleanup could not be confirmed.");
        if (removed === "rejected") throw new Error("test removal rejected");
        return removed === "success" ? ok : nonzero;
      }
      expect(args.slice(0, 4)).toEqual(["container", "ls", "--all", "--no-trunc"]);
      const filter = args[args.indexOf("--filter") + 1];
      if (filter === `id=${containerId}`) return absentAfter ? ok : { ...ok, stdout: `${containerId}\n` };
      expect(filter).toBe(`name=${name}`);
      if (listed === "unavailable") return nonzero;
      if (listed === "absent") return ok;
      return { ...ok, stdout: `${containerId}\t${listed === "owned" ? name : `${name}-different`}\n` };
    });
    return () => name;
  }

  it("keeps container execution when explicitly given the default runner and confirms automatic removal", async () => {
    fakeDocker({ listed: "absent" });
    expect(await adapter(docker).run(input)).toMatchObject({ terminal: "completed" });
    expect(docker.mock.calls.map(([, args]) => args[0])).toEqual(["image", "run", "container"]);
  });

  it("forces removal by the verified full container ID", async () => {
    fakeDocker();
    expect((await adapter().run(input)).cleanup).toBeUndefined();
    expect(docker.mock.calls.map(([, args]) => args[0])).toEqual(["image", "run", "container", "rm"]);
  });

  it.each(["rejected", "nonzero"])("accepts independently verified absence after a %s removal", async removed => {
    fakeDocker({ removed });
    expect((await adapter().run(input)).cleanup).toBeUndefined();
    expect(docker.mock.calls.map(([, args]) => args[0])).toEqual(["image", "run", "container", "rm", "container"]);
  });

  it("propagates an unconfirmed removal process even after confirming container absence", async () => {
    fakeDocker({ removed: "process-cleanup" });
    await expect(adapter().run(input)).rejects.toBeInstanceOf(ProcessCleanupError);
    expect(docker.mock.calls.map(([, args]) => args[0])).toEqual(["image", "run", "container", "rm", "container"]);
  });

  it("preserves completed inference but reports unconfirmed removal to the caller", async () => {
    const name = fakeDocker({ removed: "nonzero", absentAfter: false });
    expect(await adapter().run(input)).toMatchObject({ terminal: "completed", cleanup: { container: "unconfirmed", containerName: name() } });
  });

  it.each(["foreign", "unavailable"])("reports a %s lookup without force-removing a container", async listed => {
    const name = fakeDocker({ listed });
    expect(await adapter().run(input)).toMatchObject({ terminal: "completed", cleanup: { container: "unconfirmed", containerName: name() } });
    expect(docker.mock.calls.map(([, args]) => args[0])).toEqual(["image", "run", "container"]);
  });

  it("treats an empty list after interrupted creation as unconfirmed", async () => {
    const name = fakeDocker({ listed: "absent", rejectedRun: true });
    expect(await adapter().run(input)).toMatchObject({ terminal: "failed", cleanup: { container: "unconfirmed", containerName: name() } });
  });

  it("cleans up an owned container independently of the canceled inference signal", async () => {
    const cancel = new AbortController();
    fakeDocker({ cancel });
    const result = await adapter().run({ ...input, signal: cancel.signal });
    expect(result.terminal).toBe("canceled");
    expect(result.cleanup).toBeUndefined();
    expect(docker.mock.calls.map(([, args]) => args[0])).toEqual(["image", "run", "container", "rm"]);
  });

  it("reports unconfirmed removal of the preflight version container", async () => {
    const name = fakeDocker({ listed: "unavailable" });
    expect(await adapter().preflight(input.configuration)).toMatchObject({ ok: true, cleanup: { container: "unconfirmed", containerName: name() } });
  });
});
