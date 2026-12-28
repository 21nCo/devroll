import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findTool, tools } from "./index.js";

describe("devroll catalog", () => {
  it("lists each tool once with a matching products directory id", () => {
    const ids = tools.map((tool) => tool.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(["diffpanel", "iterbar"]);
  });

  it("finds tools by id and returns undefined for unknown ids", () => {
    expect(findTool("diffpanel")?.packageName).toBe("diffpanel");
    expect(findTool("missing")).toBeUndefined();
  });

  it("marks each released tool as preview", () => {
    expect(findTool("diffpanel")?.status).toBe("preview");
    expect(findTool("iterbar")?.status).toBe("preview");
  });

  it("freezes the catalog", () => {
    expect(Object.isFrozen(tools)).toBe(true);
    for (const tool of tools) expect(Object.isFrozen(tool)).toBe(true);
  });
});

describe("devroll front door", () => {
  it("runs both shims at the package version and restores the caller directory", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devroll-front-door-"));
    try {
      await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
        version: 1, project: { id: "test-front-door" }, profiles: { default: { proxy: false } },
      }));
      const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
      const stateDir = path.join(cwd, "state");
      for (const [name, command] of [["devroll", "ps"], ["devfn", "status"]] as const) {
        const entry = fileURLToPath(new URL("../bin/" + name + ".mjs", import.meta.url));
        const invoke = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], {
          cwd: path.dirname(cwd),
          encoding: "utf8",
          timeout: 8_000,
          env: { ...process.env, DEVROLL_LAUNCHER_VERSION: version, DEVROLL_LAUNCHER_CWD: cwd },
        });
        const result = invoke(command, "--trust", "--state-dir", stateDir, "--json");
        expect(result.status, result.stderr + result.stdout).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, state: "stopped" });
        const installed = invoke("--version");
        expect(installed.status, installed.stderr).toBe(0);
        expect(installed.stdout.trim()).toBe(version);
        expect(installed.stderr).toBe(name === "devfn"
          ? "devfn is deprecated. Use devroll instead. This alias will be removed in the next release.\n" : "");
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
