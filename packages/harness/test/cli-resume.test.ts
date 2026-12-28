import { describe, expect, it } from "vitest";

import { assertResume, buildCliLaunch, type LaunchInput, type ScopeKey } from "../src/protocol.js";

const scope: ScopeKey = { kind: "codex", homeKey: "test-home", cwdKey: "test-cwd", permission: "read-only" };
const token = "test-session:1";
const prior = Object.freeze({ ...scope, token });
const input: LaunchInput = {
  ...scope, platform: "darwin", version: "0.162.1", cwd: "/work", prompt: "--help", delivery: "argv",
  model: "test-model", effort: "high", resume: { token, prior },
};
const invalid = expect.objectContaining({ code: "HARNESSFN_INVALID_OPTION" });

describe("verified CLI resume", () => {
  it.each([["read-only", "read-only", "plan"], ["edit", "workspace-write", "acceptEdits"]] as const)(
    "keeps %s explicit and preserves positional ordering", (permission, sandbox, mode) => {
      const resume = { token, prior: { ...prior, permission } };
      const codex = buildCliLaunch({ ...input, permission, resume });
      expect(codex.args).toEqual([
        "exec", "resume", "--json", "--model", input.model, "-c", 'model_reasoning_effort="high"',
        "-c", 'sandbox_mode="' + sandbox + '"', "--", token, input.prompt,
      ]);
      expect(codex.cwd).toBe(input.cwd);
      expect(codex.display).not.toContain(token);
      const kind = "claude-code";
      const claude = buildCliLaunch({
        ...input, permission, kind, version: "2.1.296", resume: { token, prior: { ...resume.prior, kind } },
      });
      expect(claude.args).toEqual([
        "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompts", "none",
        "--permission-mode", mode, "--model", input.model, "--effort", "high", "--resume", token, "--", input.prompt,
      ]);
      expect(claude.display).not.toContain(token);
    },
  );

  it.each([
    { token: "test-other" }, { kind: "claude-code" }, { homeKey: "test-other" }, { cwdKey: "test-other" }, { permission: "edit" },
  ] as const)("checks every field in prior proof %j", (change) => {
    expect(() => buildCliLaunch({ ...input, resume: { token, prior: { ...prior, ...change } } })).toThrowError(invalid);
  });

  it("refuses missing proof, upgrades, bypass and unqualified versions", () => {
    expect(() => buildCliLaunch({ ...input, resume: { token } } as LaunchInput)).toThrowError(invalid);
    expect(() => buildCliLaunch({ ...input, permission: "edit" })).toThrowError(invalid);
    expect(() => buildCliLaunch({ ...input, permission: "danger-full-access" } as unknown as LaunchInput))
      .toThrowError(expect.objectContaining({ code: "HARNESSFN_BYPASS_REFUSED" }));
    for (const version of ["", "0.162.0", "0.162.1-beta", "1.0.0"]) {
      expect(() => buildCliLaunch({ ...input, version })).toThrowError(invalid);
    }
  });

  it("rejects unsafe tokens even with matching proof", () => {
    const check = (value: string) => assertResume(scope, value, { ...prior, token: value });
    for (const value of ["", "--help", "a/b", "a b", "a\0b", "a".repeat(257)]) expect(() => check(value)).toThrowError(invalid);
    expect(() => check("bypassPermissions")).toThrowError(expect.objectContaining({ code: "HARNESSFN_BYPASS_REFUSED" }));
    expect(() => check("a".repeat(256))).not.toThrow();
    expect(buildCliLaunch({ ...input, delivery: "stdin" }).args.slice(-3)).toEqual(["--", token, "-"]);
  });
});
