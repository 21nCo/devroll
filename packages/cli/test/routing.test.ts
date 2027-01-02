import path from "node:path";
import { Writable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/index.js";

const { runCli, executeCli, runReviewCli, serveMcp } = vi.hoisted(() => ({
  runCli: vi.fn(),
  executeCli: vi.fn(),
  runReviewCli: vi.fn(),
  serveMcp: vi.fn(),
}));

vi.mock("@devroll/dev/cli", () => ({ runCli }));
vi.mock("@devroll/probe/cli", () => ({ executeCli }));
vi.mock("@devroll/review/cli", () => ({ runReviewCli }));
vi.mock("../src/mcp.js", () => ({ serveMcp }));

const cwd = path.resolve("test-caller", "nested folder");
const env = { DEVROLL_TEST: "test-value" };
const signal = new AbortController().signal;

function capture() {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      text += chunk.toString();
      done();
    },
  });
  return { stream, read: () => text };
}

function output() {
  const stdout = capture();
  const stderr = capture();
  return { stdout, stderr, context: { cwd, env, signal, stdout: stdout.stream, stderr: stderr.stream } };
}

beforeEach(() => {
  vi.resetAllMocks();
  runCli.mockResolvedValue(3);
  executeCli.mockResolvedValue(2);
  runReviewCli.mockResolvedValue(5);
  serveMcp.mockResolvedValue(0);
});

describe("Devroll routing", () => {
  const flags = ["--config", "manifest folder/devroll.config.ts", "--state-dir", "test-state", "--json"];
  const child = ["--", "test-command", "--help", "--version", "--json", "literal value", "--", "", "$HOME"];

  it.each([
    [["up", "--name", "web=shop", "--rerun-task", "first", "--rerun-task", "second", "--timeout", "1.25"], "up"],
    [["down", "--runtime", "web"], "down"],
    [["ps", "--runtime", "web"], "status"],
    [["logs", "web", "--tail", "0"], "logs"],
    [["doctor", "--profile", "web"], "doctor"],
  ] as const)("routes root Dev command %j", async ([command, ...args], expectedCommand) => {
    const { context } = output();
    expect(await run([command, ...args, ...flags], context)).toBe(3);
    expect(runCli).toHaveBeenCalledExactlyOnceWith([expectedCommand, ...args, ...flags], expect.objectContaining({ cwd, env, signal }));
  });

  it.each([
    ["init", "--yes"],
    ["up"], ["down"], ["logs", "web"], ["doctor"],
    ["restart", "--name", "web=shop", "--trust"],
    ["status"], ["runtimes"], ["url", "shop"],
    ["ports"], ["ports", "gc"], ["ports", "report", "--output", "test-report"],
    ["attach", "docs", "--port", "4173", "--host", "::1", ...child],
    ["domains"], ["domains", "list"],
    ["domains", "register", "example.test", "--tls", "certificate", "--cert", "cert.pem", "--key", "key.pem"],
    ["domains", "unregister", "example.test"],
    ["oauth-relay"], ["oauth-relay", "status"], ["oauth-relay", "start", "example.test", "--host", "auth"], ["oauth-relay", "stop"],
    ["setup", "--dry-run"],
    ["proxy", "restart"], ["proxy", "restart", "--json"],
    ["forward-443", "check", "--check-host", "test.localhost"], ["forward-443", "print", "--no-ipv6"],
    ["forward-443", "install", "--dry-run", "--ipv6"], ["forward-443", "undo", "--dry-run"],
    ["tunnel"], ["tunnel", "list"],
    ["tunnel", "register", "test", "--nonproduction", "--domain", "example.test", "--account-id", "test-account", "--zone-id", "test-zone",
      "--tunnel-id", "test-tunnel", "--credentials-file", "test-credentials.json", "--api-token-env", "TEST_API_TOKEN"],
    ["tunnel", "register", "test", "--nonproduction", "--provider", "ngrok", "--domain", "example.test",
      "--authtoken-env", "TEST_NGROK_TOKEN", "--api-key-env", "TEST_NGROK_API_KEY"],
    ["tunnel", "register", "test", "--nonproduction", "--provider", "ngrok", "--authtoken-env", "TEST_NGROK_TOKEN", "--ephemeral"],
    ["tunnel", "unregister", "test"], ["tunnel", "urls", "--profile", "web", "--runtime", "test"],
    ["tunnel", "status", "test"], ["tunnel", "recover", "test", "--allow-public"],
    [], ["help"], ["version"], ["--help"], ["--version"],
  ].map(args => ({ args })))("forwards scoped Dev argv $args", async ({ args }) => {
    const { context } = output();
    expect(await run(["dev", ...args], context)).toBe(3);
    expect(runCli).toHaveBeenCalledExactlyOnceWith(args, expect.objectContaining({ cwd, env, signal, legacyHelp: undefined }));
  });

  const session = ["--session", "sess_test"];
  const checkpoint = ["--checkpoint", "chk_test"];
  it.each([
    [], ["help"], ["--help"], ["page", "act", "--help"],
    ["session", "start", "--config", "devroll.probe.config.ts", "--url", "https://shop.localhost", "--dev-server", "web",
      "--mode", "debug", "--browser", "chromium", "--auth-profile-id", "test-profile"],
    ["session", "stop", ...session], ["session", "list", "--artifact-root", "test-artifacts", "--json"],
    ...["console", "network", "page-errors"].map(kind => ["events", kind, ...session, "--limit", "5", "--offset", "3", "--artifact-root", "test-artifacts", "--json"]),
    ["page", "open", ...session, "--url", "https://shop.localhost"], ["page", "find", ...session, "--query", "A button"],
    ["page", "act", ...session, "--action", "fill", "--query", "An input", "--selector", "#input", "--value", "test value", "--checkpoint-after", "after-fill"],
    ["checkpoint", "create", ...session, "--name", "test", "--include-trace", "--include-styles", "--include-video", "--artifact-cap-bytes", "1000"],
    ["audit", "design", ...session, ...checkpoint, "--config", "devroll.probe.config.ts"],
    ...["record", "compare"].map(action => ["baseline", action, ...session, ...checkpoint, "--key", "home.desktop.chromium.light.1440x900.utc"]),
    ["report", "export", ...session, "--format", "markdown", "--artifact-only"],
    ["auth", "profile", "save", ...session, "--profile", "test-profile"],
    ["run", "flow", ...session, "--file", "flows/test flow.yaml", "--json"],
    ["browsers", "install", "--dry-run", "--with-deps", "firefox", "--json"],
    ["mcp", "serve"], ["mcp", "serve", "--stdio"], ["mcp", "serve", "--tcp", "0"],
  ].map(args => ({ args })))("forwards Probe argv $args", async ({ args }) => {
    const { context } = output();
    expect(await run(["probe", ...args], context)).toBe(2);
    expect(executeCli).toHaveBeenCalledExactlyOnceWith(args, {
      repoRoot: cwd, env, io: { stdout: context.stdout, stderr: context.stderr }, signal,
    });
  });

  const refs = ["--base", "main", "--head", "HEAD"];
  it.each([
    [], ["help"], ["--help"], ["--version"], ["panel", "--help"],
    [...refs, "--json"],
    ["--gate", "--root", "test workspace", "--base", "0".repeat(40), "--head", "1".repeat(40),
      "--pull-request", "17", "--output", "test output", "--trusted-config-from-base", "--issue=TEST-17"],
    ["panel", ...refs, "--since", "before", "--panel=panel.json", "--gate", "--json"],
    ["init", "--panel", "--json"], ["preflight", ...refs, "--trusted-config-from-base", "--json"],
    ["report", "--panel", "--input", "test report.json", "--json"],
    ["render", "--input", "test report.json", "--json"],
    ["evaluate", "--input", "test cases.json", "--json"],
    ["publish", "--input", "test report.json", "--repository", "example/shop", "--pull-request", "17",
      "--head", "1".repeat(40), "--profile", "test", "--publisher-login", "test-user", "--json"],
    ["--gate", "--help"],
  ].map(args => ({ args })))("forwards Review argv $args", async ({ args }) => {
    const { context } = output();
    expect(await run(["review", ...args], context)).toBe(5);
    expect(runReviewCli).toHaveBeenCalledExactlyOnceWith(args, expect.objectContaining({ cwd, env, signal }));
  });

  it.each([[], ["--stdio"]].map(args => ({ args })))("runs unified MCP with $args", async ({ args }) => {
    const { context } = output();
    expect(await run(["mcp", ...args], context)).toBe(0);
    expect(serveMcp).toHaveBeenCalledExactlyOnceWith(context, "0.2.1");
  });

  it("keeps Dev failure JSON on stdout", async () => {
    const { context, stdout, stderr } = output();
    const failure = '{"ok":false,"error":{"code":"DEVFN_CONFIG_NOT_FOUND","message":"Missing manifest"}}\n';
    runCli.mockImplementationOnce(async (_args, options) => {
      options.stdout(failure);
      return 1;
    });
    expect(await run(["up", "--json"], context)).toBe(1);
    expect(stdout.read()).toBe(failure);
    expect(stderr.read()).toBe("");
  });

  it("lets a Dev attach child inherit the terminal when the caller uses the process streams", async () => {
    const args = ["attach", "shop", "--port", "4173", ...child];
    expect(await run(["dev", ...args])).toBe(3);
    expect(runCli).toHaveBeenCalledExactlyOnceWith(args, expect.objectContaining({
      cwd: process.cwd(), stdout: undefined, stderr: undefined,
    }));
  });

  it("keeps a rejected Review gate's JSON on stdout and diagnostics on stderr", async () => {
    const { context, stdout, stderr } = output();
    const result = '{"verdict":"changes_requested","gate":{"passed":false,"reason":"changes_requested"}}\n';
    runReviewCli.mockImplementationOnce(async (_args, options) => {
      options.stderr("Test diagnostic\n");
      options.stdout(result);
      return 5;
    });
    expect(await run(["review", "--gate", ...refs, "--json"], context)).toBe(5);
    expect(stdout.read()).toBe(result);
    expect(stderr.read()).toBe("Test diagnostic\n");
  });

  it("keeps Probe failure JSON on stderr", async () => {
    const { context, stdout, stderr } = output();
    const failure = '{"ok":false,"schemaVersion":"1.0","error":{"code":"E_SESSION_NOT_FOUND","message":"Missing session","retryable":false}}\n';
    executeCli.mockImplementationOnce(async (_args, options) => {
      options.io.stderr.write(failure);
      return 3;
    });
    expect(await run(["probe", "session", "stop", ...session, "--json"], context)).toBe(3);
    expect(stdout.read()).toBe("");
    expect(stderr.read()).toBe(failure);
  });
});

describe("Devroll shell", () => {
  const rootHelp = `Devroll 0.2.1

Usage: devroll <command> [options]

  up       Start this worktree's development environment
  down     Stop the selected runtime
  ps       Show processes, services, ports and health
  logs     Read process, task and service logs
  doctor   Diagnose the development environment
  dev      Configure local environments, routes and tunnels
  probe    Run browser flows and inspect captured evidence
  review   Review a change locally or gate it in CI
  list     List Devroll products
  mcp      Serve Devroll tools over stdio or record configuration trust

Run devroll <command> --help for options.
`;
  it.each([
    { args: [], expected: rootHelp },
    { args: ["help"], expected: rootHelp },
    { args: ["--help"], expected: rootHelp },
    { args: ["help", "--json"], expected: JSON.stringify({ ok: true, help: rootHelp }) + "\n" },
    { args: ["--help", "--json"], expected: JSON.stringify({ ok: true, help: rootHelp }) + "\n" },
    { args: ["version"], expected: "0.2.1\n" },
    { args: ["--version"], expected: "0.2.1\n" },
    { args: ["version", "--json"], expected: '{"ok":true,"version":"0.2.1"}\n' },
    { args: ["--version", "--json"], expected: '{"ok":true,"version":"0.2.1"}\n' },
    { args: ["list"], expected: "Diffpanel  preview  diffpanel\nIterbar    preview  iterbar\n" },
    { args: ["list", "--help"], expected: "Usage: devroll list [--json]\n" },
    { args: ["mcp", "--help"], expected: "Usage: devroll mcp [--stdio]\n       devroll mcp trust FILE...\n" },
    { args: ["mcp", "trust", "--help"], expected: "Usage: devroll mcp trust FILE...\n" },
    { args: ["version", "--help"], expected: "Usage: devroll version [--json]\n" },
  ])("prints shell output for $args", async ({ args, expected }) => {
    const { context, stdout, stderr } = output();
    expect(await run(args, context)).toBe(0);
    expect(stdout.read()).toBe(expected);
    expect(stderr.read()).toBe("");
    expect(serveMcp).not.toHaveBeenCalled();
  });

  it.each([
    { args: ["restart", "--json"], code: "DEVROLL_UNKNOWN_COMMAND" },
    { args: ["--json"], code: "DEVROLL_INVALID_ARGUMENTS" },
    { args: ["list", "--bogus", "--json"], code: "DEVROLL_INVALID_ARGUMENTS" },
    { args: ["list", "--json", "--json"], code: "DEVROLL_INVALID_ARGUMENTS" },
    { args: ["mcp", "--tcp", "0", "--json"], code: "DEVROLL_INVALID_ARGUMENTS" },
    { args: ["mcp", "--json"], code: "DEVROLL_INVALID_ARGUMENTS" },
  ])("prints a JSON usage error for $args", async ({ args, code }) => {
    const { context, stdout, stderr } = output();
    expect(await run(args, context)).toBe(1);
    expect(stdout.read()).toBe("");
    expect(JSON.parse(stderr.read())).toEqual({ ok: false, error: { code, message: expect.any(String) } });
    expect(serveMcp).not.toHaveBeenCalled();
  });

  it.each([["--", "--json"], ["list", "--", "--json"]].map(args => ({ args })))("leaves shell flags after -- inert for $args", async ({ args }) => {
    const { context, stdout, stderr } = output();
    expect(await run(args, context)).toBe(1);
    expect(stdout.read()).toBe("");
    expect(stderr.read()).toMatch(/^(Unknown|Invalid) /);
  });
});
