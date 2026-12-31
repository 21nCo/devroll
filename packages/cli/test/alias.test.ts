import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const alias = fileURLToPath(new URL("../dist/devfn.js", import.meta.url));
const notice = "devfn is deprecated. Use devroll instead. This alias will be removed in the next release.\n";
let cwd: string;

beforeEach(async () => { cwd = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-alias-"))); });
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

function invoke(args: string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [alias, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 8_000,
    env: { ...process.env, NODE_OPTIONS: undefined, DEVROLL_LAUNCHER_VERSION: undefined, DEVROLL_LAUNCHER_CWD: undefined, ...env },
  });
}

describe("scoped devfn alias", () => {
  it("prints its notice once and retains old help and JSON", () => {
    const human = invoke(["help"]);
    expect(human.status, human.stderr).toBe(0);
    expect(human.stderr).toBe(notice);
    expect(human.stdout).toContain("Usage: devfn <command> [options]");
    expect(human.stdout).toContain("devfn.config.ts");

    const json = invoke(["--help", "--json"]);
    expect(json.status, json.stderr).toBe(0);
    expect(json.stderr).toBe(notice);
    expect(JSON.parse(json.stdout)).toEqual({ ok: true, help: human.stdout });
  });

  it("passes legacy option positions through with the original status spelling", async () => {
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "test-alias" }, profiles: { default: { proxy: false } },
    }));

    const status = invoke(["--json", "status", "--trust", "--state-dir", path.join(cwd, "state")]);
    expect(status.status, status.stderr + status.stdout).toBe(0);
    expect(status.stderr).toBe(notice);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, state: "stopped" });

    const failed = invoke(["restart", "--json", "--config", "missing.json", "--state-dir", path.join(cwd, "state")]);
    expect(failed.status, failed.stderr).toBe(1);
    expect(failed.stderr).toBe(notice);
    expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, error: { code: "DEVFN_CONFIG_NOT_FOUND" } });
  });

  it("restores the caller directory before executing the old parser", async () => {
    const caller = await realpath(await mkdtemp(path.join(cwd, "caller folder-")));
    await writeFile(path.join(caller, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "test-alias-caller" }, profiles: { default: { proxy: false } },
    }));
    const status = invoke(["status", "--config", "devfn.config.json", "--trust", "--state-dir", "test-state", "--json"], {
      DEVROLL_LAUNCHER_VERSION: "0.2.0", DEVROLL_LAUNCHER_CWD: caller,
    });
    expect(status.status, status.stderr + status.stdout).toBe(0);
    expect(status.stderr).toBe(notice);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, state: "stopped" });
  });
});
