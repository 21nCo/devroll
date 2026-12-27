import { execFile } from "node:child_process";
import { mkdtemp, realpath, mkdir, readFile, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
const exec = promisify(execFile);
it.skipIf(process.platform !== "linux")("installs outside PR dependencies, passes literal argv and rejects hostile versions", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "reviewfn-action-")));
  try {
    const yaml = await readFile(new URL("../../action/action.yml", import.meta.url), "utf8");
    const script = yaml.split("      run: |\n")[1].split("\n").map(line => line.slice(8)).join("\n");
    expect(script).not.toContain("${{");
    const workspace = path.join(root, "checkout");
    const runnerTemp = path.join(root, "temp");
    const repository = "test-owner/test-repo";
    const localPackage = path.join(workspace, "node_modules/@devroll/cli");
    await mkdir(localPackage, { recursive: true });
    await mkdir(path.join(workspace, "node_modules/.bin"), { recursive: true });
    await mkdir(runnerTemp);
    const git = { cwd: workspace, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } };
    await exec("git", ["init", "-q"], git);
    await exec("git", ["remote", "add", "origin", `https://github.com/${repository}.git`], git);
    await exec("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base"], git);
    const base = (await exec("git", ["rev-parse", "HEAD"], git)).stdout.trim();
    await exec("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "head"], git);
    const head = (await exec("git", ["rev-parse", "HEAD"], git)).stdout.trim();
    const event = path.join(root, "event.json");
    await writeFile(event, JSON.stringify({
      number: 1,
      repository: { full_name: repository },
      pull_request: { number: 1, base: { sha: base, repo: { full_name: repository } }, head: { sha: head } },
    }));
    const userConfig = path.join(runnerTemp, "npmrc.user");
    const globalConfig = path.join(runnerTemp, "npmrc.global");
    await writeFile(userConfig, ""); await writeFile(globalConfig, "");
    const npm = path.join(path.dirname(process.execPath), "npm");
    const registry = await exec(npm, ["config", "get", "registry", `--userconfig=${userConfig}`, `--globalconfig=${globalConfig}`, "--registry=https://registry.npmjs.org"], { cwd: runnerTemp });
    expect(new URL(registry.stdout.trim()).href).toBe("https://registry.npmjs.org/");
    await writeFile(path.join(localPackage, "package.json"), JSON.stringify({ name: "@devroll/cli", version: "0.1.0", bin: { devroll: "./dist/bin.js" } }));
    const malicious = path.join(localPackage, "dist/bin.js");
    await mkdir(path.dirname(malicious));
    await writeFile(malicious, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(path.join(root, "local-binary-ran"))}, 'bad')\n`);
    await chmod(malicious, 0o700);
    await writeFile(path.join(workspace, "node_modules/.bin/devroll"), await readFile(malicious), { mode: 0o700 });
    // Controlled installer exercises the actual Action shell and installed entrypoint.
    const executable = path.join(root, "npm");
    const argvFile = path.join(root, "args.json");
    const entrypoint = `require("node:fs").writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));`;
    await writeFile(executable, `#!${process.execPath}
const fs=require('fs'),path=require('path');
const args=process.argv.slice(2),prefix=args[args.indexOf('--prefix')+1];
const workspace=${JSON.stringify(workspace)};
if(args[0]!=='install'||!args.includes('--ignore-scripts')||!args.includes('@devroll/cli@0.1.0')||process.cwd()!==prefix||prefix.startsWith(workspace+path.sep))process.exit(8);
const target=path.join(prefix,'node_modules/@devroll/cli/dist');fs.mkdirSync(target,{recursive:true});
fs.writeFileSync(path.join(target,'bin.js'),${JSON.stringify(entrypoint)});
`);
    await chmod(executable, 0o700);
    const hostile = `$(touch ${path.join(root, 'injected')}); \" literal`;
    const output = path.join(root, "output");
    const env = {
      PATH: `${root}:${process.env.PATH}`, RUNNER_TEMP: runnerTemp,
      GITHUB_WORKSPACE: workspace, GITHUB_REPOSITORY: repository, GITHUB_SHA: head,
      GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, GITHUB_SERVER_URL: "https://github.com",
      DEVROLL_REVIEW_VERSION: "0.1.0", DEVROLL_REVIEW_BASE: base, DEVROLL_REVIEW_HEAD: head,
      DEVROLL_REVIEW_PR: "1", DEVROLL_REVIEW_ISSUE: hostile, DEVROLL_REVIEW_OUTPUT: output,
      OPENAI_BASE_URL: "https://proxy.example.invalid/v1",
    };
    await exec("bash", ["-c", script], { cwd: runnerTemp, env });
    const captured = JSON.parse(await readFile(argvFile, "utf8"));
    expect(captured.args).toEqual([
      "review", "--gate", "--root", workspace, "--base", base, "--head", head,
      "--pull-request", "1", "--output", output, "--trusted-config-from-base", `--issue=${hostile}`,
    ]);
    expect(captured.cwd.startsWith(runnerTemp + path.sep)).toBe(true);
    await expect(readFile(path.join(root, "local-binary-ran"))).rejects.toThrow();
    await expect(readFile(path.join(root, "injected"))).rejects.toThrow();
    await expect(readFile(path.join(captured.cwd, "node_modules/@devroll/cli/dist/bin.js"))).rejects.toThrow();
    await expect(exec("bash", ["-c", script], { cwd: runnerTemp, env: { ...env, DEVROLL_REVIEW_VERSION: hostile } })).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});
