import { describe, expect, it } from "vitest";

import { cliEnvironment, credentialRole, identityArgs, parseLogin, type HomeInput } from "../src/protocol.js";

const safe = { PATH: "/bin", HOME: "/default", LC_ALL: "C", LC_TIME: "C", TZ: "UTC" };
const source = Object.freeze({
  ...safe, EXTRA: "host", CODEX_HOME: "/old", claude_config_dir: "/old", CLAUDECODE: "1",
  CODEX_API_KEY: "test-api-key", ANTHROPIC_API_KEY: "test-api-key", OPENAI_API_KEY: "test-api-key",
  CLAUDE_CODE_USE_BEDROCK: "1", OPENAI_BASE_URL: "test-url", AWS_PROFILE: "test-profile",
  HTTPS_PROXY: "test-proxy", NODE_OPTIONS: "test-option", ld_preload: "test-library", DYLD_INSERT_LIBRARIES: "test-library",
  Outright_Anthropic_Api_Key: "test-api-key", LC_SECRET: "test-secret", OTHER_API_KEY: "test-api-key",
  CLAUDE_CODE_SESSION_ACCESS_TOKEN: "test-api-token", CODEX_THREAD_ID: "test-thread",
});
const base: HomeInput = { kind: "codex", platform: "linux", home: null, source };

describe("cliEnvironment", () => {
  it.each(["codex", "claude-code"] as const)("isolates %s for both probe and launch", (kind) => {
    const input = { ...base, kind, allow: Object.keys(source), home: "/selected" };
    const probe = cliEnvironment(input);
    const launch = cliEnvironment(input);
    expect(probe).toEqual({ ...safe, [kind === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]: input.home });
    expect(launch).toEqual(probe);
    expect(launch).not.toBe(probe);
    expect(cliEnvironment({ ...base, kind })).toEqual(safe);
    const provider = kind === "codex"
      ? { CODEX_API_KEY: "test-api-key", OPENAI_BASE_URL: "test-url" }
      : { ANTHROPIC_API_KEY: "test-api-key", CLAUDE_CODE_USE_BEDROCK: "1" };
    expect(cliEnvironment({ ...input, home: null })).toEqual({ ...safe, EXTRA: "host", ...provider });
  });

  it("uses Windows casing only on Windows and refuses ambiguous sources", () => {
    const windows = { ...base, platform: "win32", source: { Path: "bin", SystemRoot: "system", Temp: "temp" } } as const;
    expect(cliEnvironment(windows)).toEqual(windows.source);
    expect(cliEnvironment({ ...windows, platform: "darwin" })).toEqual({});
    for (const conflicts of [{ PATH: "a", Path: "b" }, { Codex_Home: "a", CODEX_HOME: "b" }]) {
      expect(() => cliEnvironment({ ...windows, source: conflicts })).toThrow(/Duplicate/);
    }
  });

  it.each([{ home: "relative" }, { home: "/bad\0home" }, { allow: ["A=B"] }, { source: { PATH: "bad\0path" } }])(
    "rejects invalid environment inputs", (invalid) => {
      expect(() => cliEnvironment({ ...base, ...invalid })).toThrowError(expect.objectContaining({ code: "HARNESSFN_INVALID_OPTION" }));
    },
  );
});

describe("account provenance", () => {
  it.each([
    ["codex", "codeX_home", "home"], ["codex", "OpenAI_Api_Key", "inert"], ["codex", "CODEX_API_KEY", "unreported"],
    ["codex", "CODEX_ACCESS_TOKEN", "credential"], ["codex", "OPENAI_IDENTITY_TOKEN_FILE", "credential"],
    ["codex", "ANTHROPIC_API_KEY", "other"], ["claude-code", "Claude_Config_Dir", "home"],
    ["claude-code", "ANTHROPIC_DEFAULT_OPUS_MODEL", "other"], ["claude-code", "ANTHROPIC_BASE_URL", "credential"],
    ["claude-code", "claude_code_use_vertex", "switch"], ["claude-code", "CLAUDE_CODE_USE_NATIVE_FILE_SEARCH", "other"],
    ["claude-code", "CLAUDE_CODE_OAUTH_TOKEN", "credential"], ["claude-code", "CLAUDE_CODE_SESSION_ACCESS_TOKEN", "credential"],
  ] as const)("classifies %s %s", (kind, name, role) => {
    expect(credentialRole(kind, name)).toBe(role);
  });

  it("uses dedicated status commands and discards masked credentials", () => {
    expect(identityArgs("claude-code")).toEqual(["auth", "status", "--json"]);
    expect(identityArgs("codex")).toEqual(["login", "status"]);
    expect(parseLogin("codex", "Logged in using an API key - test-***key\r\n")).toEqual({
      method: "api-key", signedIn: true, ownLogin: true, email: null, organization: null, plan: null,
    });
    expect(parseLogin("codex", "Not logged in")).toMatchObject({ signedIn: false, ownLogin: false });
  });

  it.each([
    ["workload identity", "workload-identity", false], ["ChatGPT", "chatgpt", true], ["access token", "access-token", true],
    ["personal access token", "personal-access-token", true], ["Amazon Bedrock API key", "bedrock-api-key", true],
    ["Amazon Bedrock AWS access keys", "bedrock-access-keys", true],
  ] as const)("recognizes %s from an isolated probe", (label, method, ownLogin) => {
    expect(parseLogin("codex", "Logged in using " + label)).toMatchObject({ signedIn: true, method, ownLogin });
  });

  it.each([
    ["claude.ai", null, true], ["api_key", "/login managed key", true], ["api_key", "ANTHROPIC_API_KEY", false],
    ["oauth_token", null, false], ["third_party", null, false], ["api_key_helper", null, false],
  ] as const)("checks the source of %s", (authMethod, apiKeySource, ownLogin) => {
    const data = { authMethod, apiKeySource, orgName: " team\u0007", subscriptionType: "p".repeat(201) };
    const read = (loggedIn: boolean) => parseLogin("claude-code", JSON.stringify({ ...data, loggedIn }));
    expect(read(true)).toEqual({ signedIn: true, ownLogin, method: authMethod, organization: "team", plan: "p".repeat(200), email: null });
    expect(read(false)?.ownLogin).toBe(false);
  });

  it("rejects ambiguous, oversized or malformed status", () => {
    expect(parseLogin("codex", "Logged in using ChatGPT\nNot logged in")).toBeNull();
    expect(parseLogin("codex", "Logged in using unknown")).toBeNull();
    expect(parseLogin("claude-code", '{"loggedIn":"false"}')).toBeNull();
    expect(parseLogin("claude-code", JSON.stringify({ loggedIn: true, orgName: "😀".repeat(16384) }))).toBeNull();
  });
});
