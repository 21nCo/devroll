import { describe, expect, it } from "vitest";

import { checkCliVersion, cliRange } from "../src/protocol.js";
import { parseVersion } from "../src/version.js";

describe("CLI version qualification", () => {
  it.each([
    ["codex", "one-shot", "0.162.0", "0.162.1", "0.162.2", 1],
    ["codex", "session", "0.179.99", "0.180.0", "0.180.1", 1],
    ["claude-code", "one-shot", "2.1.295", "2.1.296", "2.1.297", 3],
    ["claude-code", "session", "2.1.313", "2.1.314", "2.1.315", 3],
  ] as const)("checks the %s %s interval", (kind, profile, before, minimum, after, belowMajor) => {
    const range = cliRange(kind, profile);
    expect(range).toEqual({ minimum, belowMajor });
    expect(checkCliVersion(before, range).reason).toBe("below-minimum");
    expect(checkCliVersion(minimum, range)).toEqual({ version: minimum, ok: true, reason: "ok" });
    expect(checkCliVersion(after, range).ok).toBe(true);
    expect(checkCliVersion(belowMajor + ".0.0", range).reason).toBe("major-unsupported");
  });

  const range = cliRange("codex", "one-shot");
  it("checks raw banners including prereleases without changing legacy parsing", () => {
    const banner = "codex-cli 0.162.1-rc.1+build.2\n";
    expect(parseVersion(banner)).toBe("0.162.1");
    expect(checkCliVersion(banner, range)).toEqual({ ok: false, version: "0.162.1-rc.1", reason: "prerelease" });
    expect(checkCliVersion("codex-cli v0.162.1+build-1\r\n", range).ok).toBe(true);
    expect(checkCliVersion("2.1.296 (Claude Code)", cliRange("claude-code", "one-shot")).ok).toBe(true);
  });

  it.each([
    "0.162.1 0.162.2", "0.162.1\n0.162.1", "other 0.180.0", "0.162.1.3", "0.162.1-",
    "0.162.1+foo..bar", "0.162.1-rc.01", "00.180.0", "0.9007199254740992.1", "1.2.9007199254740992",
  ])("refuses malformed output %s", (output) => {
    expect(checkCliVersion(output, range)).toEqual({ ok: false, version: null, reason: "malformed" });
  });

  it.each([["0.2", 1], ["0.1.0-rc", 1], ["1.0.0", 1], ["0.0.1", 1.5], ["0.1.0", Infinity]] as const)(
    "refuses an invalid range %s to %s", (minimum, belowMajor) => {
      expect(() => checkCliVersion("0.180.0", { minimum, belowMajor })).toThrowError(
        expect.objectContaining({ code: "HARNESSFN_INVALID_OPTION" }),
      );
    },
  );
});
