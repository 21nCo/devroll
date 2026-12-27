import { describe, expect, it } from "vitest";

import { transcriptFixture } from "./fixtures/transcript.js";
import { AGENT, LAUNCH } from "./launcher.js";
import { CliHarnessAdapter } from "../../src/harness-cli/index.js";

// Its own test file, so no other test has raised this process's peak resident memory first.
describe("CliHarnessAdapter redaction cost", () => {
  it("redacts a 4 MB escape-dense transcript with nested, overlapping credentials in bounded memory and time", async () => {
    const credential = ["test", '"cred"', "\\value"].join("-");
    const nested = [1, 2, 3].map(depth => Array.from({ length: depth }).reduce<string>(text => JSON.stringify(text), credential));
    const answer = JSON.stringify({ findings: [], evidence: [], inspectedPaths: ["src/index.ts"], uninspected: [] });
    const stdout = `${"a\\n".repeat(1_300_000)}\n${`${credential}${nested.join("")}`.repeat(2_000)}\n${answer}\n`;
    const { input, runner } = transcriptFixture(stdout, AGENT, LAUNCH);
    const before = process.resourceUsage().maxRSS;
    const started = performance.now();
    const output = await new CliHarnessAdapter({ environment: { PATH: process.env.PATH, REVIEW_AUTH: credential }, runner }).run(input);
    const elapsed = performance.now() - started;
    expect(output.terminal).toBe("completed");
    expect(output.transcript).not.toMatch(/cred|value/);
    expect(output.transcript).toContain('"inspectedPaths"');
    // maxRSS is in kibibytes. Decoding each level into an offset table per character took about 300 MiB here.
    expect((process.resourceUsage().maxRSS - before) / 1024).toBeLessThan(160);
    expect(elapsed).toBeLessThan(5_000);
  }, 30_000);
});
