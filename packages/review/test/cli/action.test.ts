import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, it } from "vitest";
import { parseArguments } from "../../src/cli/arguments.js";
import { runReviewCli } from "../../src/cli/main.js";

const action = new URL("../../action/action.yml", import.meta.url);

it.skipIf(process.platform === "win32")("routes the exact Action argv as an option-first gated single review", async () => {
  const yaml = await readFile(action, "utf8");
  const command = yaml.split("\n").map(line => line.startsWith("        ") ? line.slice(8) : line)
    .slice(yaml.split("\n").findIndex(line => line.trim() === "issue_args=()")).join("\n");
  expect(command).toContain('"$tool_dir/node_modules/@devroll/cli/dist/bin.js" review --gate');
  const root = await mkdtemp(path.join(tmpdir(), "devroll-review-action-"));
  try {
    const bin = path.join(root, "node_modules/@devroll/cli/dist/bin.js");
    await mkdir(path.dirname(bin), { recursive: true });
    await writeFile(bin, "process.stdout.write(JSON.stringify(process.argv.slice(2))); process.exitCode = 5;\n");
    execFileSync("git", ["init", "-q"], { cwd: root, timeout: 5_000 });
    for (const issue of ["", "test issue --json"]) {
      const env = { PATH: process.env.PATH, node_bin: process.execPath, tool_dir: root, workspace: root, runner_temp: tmpdir(),
        DEVROLL_REVIEW_BASE: "a".repeat(40), DEVROLL_REVIEW_HEAD: "b".repeat(40), DEVROLL_REVIEW_PR: "19",
        DEVROLL_REVIEW_OUTPUT: path.join(root, "retained output"), DEVROLL_REVIEW_ISSUE: issue, OPENAI_BASE_URL: "https://proxy.example.invalid" };
      // The Action's `shell: bash` reads no startup files either.
      const run = spawnSync("/bin/bash", ["--noprofile", "--norc", "-eu", "-c", command], { cwd: root, env, encoding: "utf8", timeout: 5_000 });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(5);
      const argv: string[] = JSON.parse(run.stdout);
      expect(argv).toEqual(["review", "--gate", "--root", root, "--base", env.DEVROLL_REVIEW_BASE, "--head", env.DEVROLL_REVIEW_HEAD,
        "--pull-request", "19", "--output", env.DEVROLL_REVIEW_OUTPUT, "--trusted-config-from-base", ...(issue ? [`--issue=${issue}`] : [])]);
      const parsed = parseArguments(argv.slice(1));
      expect(parsed.command).toBe("review");
      expect(parsed.flags.get("gate")).toBe(true);
      expect(parsed.flags.get("issue")).toBe(issue || undefined);

      const errors: string[] = [];
      const exit = await runReviewCli(argv.slice(1), { env: {}, stdout: () => { throw new Error("Unexpected stdout"); }, stderr: text => errors.push(text) });
      expect(exit).toBe(1);
      expect(errors.join("")).toContain("rev-parse");
      expect(errors.join("")).not.toContain("Unknown");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
