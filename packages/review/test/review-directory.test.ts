import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, DEFAULT_POLICY } from "../src/core/defaults.js";
import * as executables from "../src/core/executable.js";
import { loadPanelPolicy } from "../src/core/panel/policy.js";
import { LEGACY_REVIEW_DIRECTORY as legacy, REVIEW_DIRECTORY as current, resolveReviewDirectory, reviewGit } from "../src/core/review-directory.js";
import { initializeConfiguration, initializePanelPolicy, PANEL_POLICY_TEMPLATE } from "../src/cli/config.js";
import { runReviewCli } from "../src/cli/main.js";
import { loadRunConfiguration, parseArguments } from "../src/cli/panel.js";

const roots: string[] = [];

async function temporary() {
  const root = await mkdtemp(path.join(tmpdir(), "devroll-review-directory-"));
  roots.push(root);
  return root;
}

it.skipIf(process.platform === "win32")("waits for a canceled Git process to exit", async () => {
  const root = await temporary();
  const script = path.join(root, "git.mjs");
  const state = path.join(root, "state");
  await writeFile(script, `import { existsSync, writeFileSync } from "node:fs";
process.once("SIGTERM", () => {
  setInterval(() => { if (existsSync("release")) process.exit(0); }, 10);
  writeFileSync("state", "stopping");
});
process.once("exit", () => writeFileSync("state", "exited"));
writeFileSync("state", "ready");
setTimeout(() => process.exit(1), 10_000);
`);
  const controller = new AbortController();
  const executable = vi.spyOn(executables, "resolveTrustedExecutable").mockResolvedValue(process.execPath);
  let settled = false;
  const status = () => readFile(state, "utf8").catch(() => "");
  const result = reviewGit(root, [script], controller.signal).catch((error: unknown) => error).then(async error => {
    settled = true;
    return { error, state: await status() };
  });
  try {
    await expect.poll(status, { timeout: 4_000 }).toBe("ready");
    controller.abort();
    await expect.poll(status).toBe("stopping");
    expect(settled).toBe(false);
  } finally {
    controller.abort();
    executable.mockRestore();
    await writeFile(path.join(root, "release"), "");
    await result;
    await expect.poll(status, { timeout: 6_000 }).toBe("exited");
  }
  expect(await result).toMatchObject({ error: { name: "AbortError", code: "ABORT_ERR" }, state: "exited" });
});

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    timeout: 5_000,
  }).trim();
}

async function put(root: string, directory: string, file: string, value: unknown) {
  await mkdir(path.join(root, directory), { recursive: true });
  await writeFile(path.join(root, directory, file), JSON.stringify(value));
}

function commit(root: string, message: string) {
  git(root, "add", "--all");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
}

it("chooses the new folder, then the legacy folder, based on configuration files alone", async () => {
  const root = await temporary();
  await put(root, `${legacy}/output`, "report.json", {});
  await expect(resolveReviewDirectory(root)).resolves.toBe(current);
  await put(root, legacy, "config.json", DEFAULT_CONFIG);
  await expect(resolveReviewDirectory(root)).resolves.toBe(legacy);
  await put(root, current, "panel.json", PANEL_POLICY_TEMPLATE);
  await expect(resolveReviewDirectory(root)).resolves.toBe(current);
  await expect(loadRunConfiguration(root, "", new Map(), {})).rejects.toThrow(/config.json/);
});

it("uses independently selected committed folders and refuses a weaker policy introduced under the other name", async () => {
  const root = await temporary();
  git(root, "init", "-q");
  await put(root, legacy, "config.json", DEFAULT_CONFIG);
  await put(root, legacy, "policy.json", DEFAULT_POLICY);
  await put(root, legacy, "panel.json", PANEL_POLICY_TEMPLATE);
  const base = commit(root, "trusted base");
  await put(root, current, "panel.json", { ...PANEL_POLICY_TEMPLATE, maxConcurrentSlots: 1 });
  const head = commit(root, "tighten in new folder");
  await expect(resolveReviewDirectory(root, base)).resolves.toBe(legacy);
  await expect(resolveReviewDirectory(root, head)).resolves.toBe(current);
  await expect(resolveReviewDirectory(root)).resolves.toBe(current);
  await expect(loadPanelPolicy({ root, base, head, trustedFromBase: true })).resolves.toMatchObject({
    source: "base+repository", policy: { maxConcurrentSlots: 1 },
  });
  const flags = parseArguments(["--base", base, "--head", head, "--pull-request", "9"]).flags;
  await expect(loadRunConfiguration(root, base, flags, {})).resolves.toMatchObject({ config: DEFAULT_CONFIG, policy: DEFAULT_POLICY });
  await put(root, current, "panel.json", { ...PANEL_POLICY_TEMPLATE, quorum: { stage1: 0, stage2: 0 } });
  const weakened = commit(root, "try to lower quorum");
  await expect(loadPanelPolicy({ root, base, head: weakened, trustedFromBase: true })).rejects.toMatchObject({ code: "REVIEWFN_PANEL_POLICY_WEAKENED" });
});

it("requires inputs in the selected base folder and never borrows them from the head or the other folder", async () => {
  const root = await temporary();
  git(root, "init", "-q");
  await put(root, legacy, "panel.json", PANEL_POLICY_TEMPLATE);
  await put(root, current, "config.json", DEFAULT_CONFIG);
  const base = commit(root, "incomplete trusted configuration");
  await put(root, current, "panel.json", PANEL_POLICY_TEMPLATE);
  await put(root, current, "policy.json", DEFAULT_POLICY);
  const head = commit(root, "add review inputs");
  await expect(loadPanelPolicy({ root, base, head, trustedFromBase: true })).rejects.toThrow(/has no panel policy at .devroll\/review/);
  await expect(loadRunConfiguration(root, base, new Map(), { GITHUB_EVENT_PULL_REQUEST_NUMBER: "9" })).rejects.toThrow(/missing .devroll\/review\/policy.json/);
});

it("initializes only the current directory and refuses existing files under either name", async () => {
  const root = await temporary();
  await expect(initializeConfiguration(root)).resolves.toEqual([path.join(root, current, "config.json"), path.join(root, current, "policy.json")]);
  await expect(initializeConfiguration(root)).rejects.toThrow(/overwrite/);
  await put(root, legacy, "panel.json", PANEL_POLICY_TEMPLATE);
  await expect(initializePanelPolicy(root)).rejects.toThrow(/overwrite .reviewfn\/panel.json/);
  const another = await temporary();
  await put(another, legacy, "policy.json", DEFAULT_POLICY);
  await expect(initializeConfiguration(another)).rejects.toThrow(/overwrite .reviewfn\/policy.json/);
  const panelOnly = await temporary();
  await put(panelOnly, legacy, "panel.json", PANEL_POLICY_TEMPLATE);
  await expect(initializeConfiguration(panelOnly)).rejects.toThrow("Refusing to write .devroll/review/config.json and .devroll/review/policy.json beside an existing .reviewfn/panel.json. Move .reviewfn to .devroll/review, or add .reviewfn/config.json and .reviewfn/policy.json by hand.");
  await expect(resolveReviewDirectory(panelOnly)).resolves.toBe(legacy);
});

it("finds a retained report in the fallback folder and emits one legacy notice", async () => {
  const root = await temporary();
  await put(root, current, "config.json", DEFAULT_CONFIG);
  const report = { change: {}, configuration: { harness: {}, inference: {} }, coverageReasons: [], requirements: [], assessments: [], findings: [], evidence: [], tests: [], uninspected: [], limitations: [] };
  await put(root, `${legacy}/output`, "report.json", report);
  const stdout: string[] = [], stderr: string[] = [];
  const code = await runReviewCli(["report", "--json"], { cwd: root, env: {}, stdout: text => stdout.push(text), stderr: text => stderr.push(text) });
  expect(code).toBe(0);
  expect(JSON.parse(stdout.join(""))).toEqual({ report });
  expect(stderr).toEqual([expect.stringContaining("legacy .reviewfn")]);
});
