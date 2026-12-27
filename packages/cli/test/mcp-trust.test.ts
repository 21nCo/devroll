import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { defaultStateDir, isProjectTrusted } from "@devroll/dev/config";
import { afterEach, beforeEach, expect, it } from "vitest";
import { run } from "../src/index.js";

let folder: string;
let cwd: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-mcp-trust-")));
  cwd = path.join(folder, "workspace");
  env = { XDG_STATE_HOME: path.join(folder, "state") };
  await mkdir(cwd);
  await writeFile(path.join(cwd, "config.json"), "{}");
});

afterEach(() => rm(folder, { recursive: true, force: true }));

async function trust(...files: string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "", err = "";
  stdout.setEncoding("utf8").on("data", text => { out += text; });
  stderr.setEncoding("utf8").on("data", text => { err += text; });
  const status = await run(["mcp", "trust", ...files], { cwd, env, stdout, stderr });
  return { status, out, err };
}

it("checks every file before recording any trust", async () => {
  await writeFile(path.join(folder, "outside.json"), "{}");
  await symlink(path.join(folder, "outside.json"), path.join(cwd, "escape.json"));
  for (const files of [[], ["--unknown"], ["config.json", "."], ["config.json", "missing.json"],
    ["config.json", "../outside.json"], ["config.json", "escape.json"]]) {
    expect(await trust(...files)).toMatchObject({ status: 1, out: "", err: expect.any(String) });
    expect(await isProjectTrusted(cwd, path.join(cwd, "config.json"), defaultStateDir(env))).toBe(false);
  }
});

it("records canonical workspace and file paths and prints one confirmation per file", async () => {
  const root = cwd;
  await writeFile(path.join(root, "policy.json"), "{}");
  await symlink(path.join(root, "config.json"), path.join(root, "config link.json"));
  cwd = path.join(folder, "workspace-link");
  await symlink(root, cwd, "junction");
  expect(await trust("config link.json", "policy.json")).toEqual({
    status: 0, err: "", out: `Trusted config.json for agent tools in ${root}.\nTrusted policy.json for agent tools in ${root}.\nTrust ends when a file changes.\n`,
  });
  for (const file of ["config.json", "policy.json"]) {
    expect(await isProjectTrusted(root, path.join(root, file), defaultStateDir(env))).toBe(true);
  }
});
