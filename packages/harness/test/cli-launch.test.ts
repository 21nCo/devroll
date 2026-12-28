import { describe, expect, it, vi } from "vitest";

import { buildCliLaunch, type LaunchInput } from "../src/protocol.js";

// Fail while loading the protocol if a runtime dependency reaches the process layer.
vi.mock("../src/process.js", () => { throw new Error("Protocol imported the session process driver"); });
vi.mock("node:child_process", () => { throw new Error("Protocol imported child_process"); });
vi.mock("node:process", () => { throw new Error("Protocol imported process"); });

const codex: LaunchInput = {
  kind: "codex", permission: "edit", platform: "linux", cwd: "/work tree/日", homeKey: "test-home", cwdKey: "test-work",
  version: "codex-cli 0.162.1", prompt: "--dangerously-skip-permissions\n🌲", delivery: "argv",
};
const claude: LaunchInput = {
  ...codex, kind: "claude-code", platform: "darwin", permission: "read-only", version: "2.1.296 (Claude Code)",
};
const prefix = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompts", "none"];
const invalid = expect.objectContaining({ code: "HARNESSFN_INVALID_OPTION" });

describe("buildCliLaunch", () => {
  it("keeps option-like Unicode prompts positional and private in the display", () => {
    const model = "provider/model:v1.0+fast@region[1m]";
    const first = buildCliLaunch({ ...codex, model });
    expect(first).toMatchObject({
      executable: "codex", cwd: codex.cwd, stdin: null,
      args: ["exec", "--json", "-C", codex.cwd, "--sandbox", "workspace-write", "--model", model, "--", codex.prompt],
    });
    const second = buildCliLaunch({ ...claude, model: "" });
    expect(second).toMatchObject({
      executable: "claude", cwd: claude.cwd, stdin: null,
      args: [...prefix, "--permission-mode", "plan", "--", claude.prompt],
    });
    for (const launch of [first, second]) {
      for (const privateValue of [codex.cwd, codex.prompt, model]) expect(launch.display).not.toContain(privateValue);
    }
  });

  it.each([
    { cwd: "relative" }, { cwd: "/bad\0path" }, { cwd: "C:\\folder" }, { prompt: "bad\0prompt" },
    { model: "a".repeat(201) }, { model: "-c" }, { model: "bad name" }, { model: "a=b" }, { model: "a\0b" },
    { delivery: "pipe" }, { args: ["--help"] }, { env: {} }, { mcpServers: {} }, { executable: "other" },
    { version: "0.162.0" }, { version: "0.180.0-rc.1" }, { homeKey: "" }, { cwdKey: " " }, { permission: "admin" },
  ])("rejects invalid options %j", (overrides) => {
    expect(() => buildCliLaunch({ ...codex, ...overrides } as LaunchInput)).toThrowError(invalid);
  });

  it("refuses bypass options even inside otherwise valid identifiers", () => {
    for (const model of ["--dangerously-skip-permissions", "bypassPermissions", "model-danger-full-access"]) {
      expect(() => buildCliLaunch({ ...claude, model })).toThrowError(expect.objectContaining({ code: "HARNESSFN_BYPASS_REFUSED" }));
    }
    expect(buildCliLaunch({ ...codex, model: "a".repeat(200) }).args).toContain("a".repeat(200));
  });

  it("counts argv bytes and keeps exact Codex stdin separate", () => {
    const prompt = "🦉".repeat(65536);
    expect(buildCliLaunch({ ...codex, prompt }).args.at(-1)).toBe(prompt);
    expect(() => buildCliLaunch({ ...claude, prompt: prompt + "a" })).toThrowError(invalid);
    const stdin = prompt + "\r\n ";
    const launch = buildCliLaunch({ ...codex, delivery: "stdin", prompt: stdin });
    expect(launch.stdin).toBe(stdin);
    expect(launch.args.slice(-2)).toEqual(["--", "-"]);
    expect(() => buildCliLaunch({ ...claude, delivery: "stdin" })).toThrowError(invalid);
    expect(() => buildCliLaunch({ ...codex, prompt: "-" })).toThrowError(invalid);
  });

  it("requires a supported launch platform", () => {
    expect(() => buildCliLaunch({ ...codex, platform: "unknown" } as unknown as LaunchInput))
      .toThrowError(expect.objectContaining({ code: "HARNESSFN_UNSUPPORTED_PLATFORM" }));
  });
});

describe("CLI effort", () => {
  it.each(["low", "medium", "high", "xhigh"] as const)("encodes %s after the model", (effort) => {
    const model = "test-model";
    for (const input of [codex, claude]) {
      const plain = buildCliLaunch({ ...input, model });
      const flags = input.kind === "codex" ? ["-c", 'model_reasoning_effort="' + effort + '"'] : ["--effort", effort];
      expect(plain.args.slice(-4)).toEqual(["--model", model, "--", input.prompt]);
      expect(buildCliLaunch({ ...input, model, effort }).args).toEqual([...plain.args.slice(0, -2), ...flags, "--", input.prompt]);
    }
  });

  it.each(["", "HIGH", "max", "--help", null, 1])("rejects malformed effort %j", (effort) => {
    expect(() => buildCliLaunch({ ...codex, effort } as LaunchInput)).toThrowError(invalid);
  });

  it("refuses the plan-mode haiku alias without rewriting full IDs", () => {
    expect(() => buildCliLaunch({ ...claude, model: "haiku" })).toThrowError(invalid);
    expect(buildCliLaunch({ ...claude, model: "claude-haiku-5-5" }).args).toContain("claude-haiku-5-5");
    expect(buildCliLaunch({ ...claude, permission: "edit", model: "haiku" }).args).toContain("haiku");
  });
});
