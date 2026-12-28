import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { processGroupGone, stopProcessGroup } from "../../src/processes/group.js";
import { processExists } from "../../src/processes/identity.js";
import { fixtureProcess, signalFixtureProcess, stopChild } from "../../test-support/child-processes.mjs";

const CONTROL_KEYS = ["DEVFN_WRAPPED_COMMAND", "DEVFN_REDACT_KEYS", "DEVFN_WRAPPER_DRAIN_MS", "DEVFN_DISCARD_OUTPUT"];

// The package's own build may not exist when its tests run, so the wrapper
// is transpiled from source into a temporary module directory.
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "devfn-wrapper-"));
  await writeFile(path.join(dir, "package.json"), '{ "type": "module" }');
  await Promise.all(["config", "processes"].map((name) => mkdir(path.join(dir, name))));
  for (const module of ["processes/wrapper", "processes/redaction", "processes/group", "processes/identity", "processes/types", "config/process-identity", "config/system-programs"]) {
    const source = await readFile(new URL(`../../src/${module}.ts`, import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    await writeFile(path.join(dir, `${module}.js`), outputText);
  }
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe.skipIf(process.platform === "win32")("service wrapper shutdown", () => {
  it.each(["late child", "failed listing"])("keeps a verified leader through escalation with a %s", async scenario => {
    const late = scenario === "late child";
    const record = path.join(dir, scenario);
    const script = `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { processBirthSignature } from "./processes/identity.js";
      async function record(pid) {
        writeFileSync(${JSON.stringify(record)}, JSON.stringify({ pid, birthSignature: await processBirthSignature(pid) }));
      }
      if (${late}) {
        process.once("SIGTERM", async () => {
          const helper = spawn("sleep", ["15"], { stdio: "ignore" });
          await record(helper.pid);
          process.exit(0);
        });
      } else {
        process.on("SIGTERM", () => {});
        await record(process.pid);
      }
      console.log("ready");
      setTimeout(() => {}, 15000);
    `;
    const wrapper = spawn(process.execPath, ["processes/wrapper.js"], {
      cwd: dir, detached: true, stdio: ["ignore", "pipe", "inherit", "ipc"],
      env: { ...process.env, DEVFN_REDACT_KEYS: "[]", DEVFN_WRAPPED_COMMAND: JSON.stringify([process.execPath, "--input-type=module", "-e", script]) },
    });
    const owner = await fixtureProcess(wrapper);
    const prototype = ChildProcess.prototype as ChildProcess & { spawn(options: { args: string[] }): number };
    const original = prototype.spawn;
    let injected = false;
    const listing = vi.spyOn(prototype, "spawn").mockImplementation(function (this: ChildProcess, options) {
      if (!late && !injected && options.args.includes("-Aww")) {
        injected = true;
        throw new Error("test listing failure");
      }
      return original.call(this, options);
    });
    try {
      expect(owner?.birthSignature).toBeTruthy();
      wrapper.send("start");
      await once(wrapper.stdout!, "data", { signal: AbortSignal.timeout(5000) });
      await stopProcessGroup(owner!, "test service", 500);
      expect(injected).toBe(!late);
      expect(await processGroupGone(owner!)).toBe(true);
      expect(processExists(JSON.parse(await readFile(record, "utf8")).pid)).toBe(false);
    } finally {
      listing.mockRestore();
      await signalFixtureProcess(owner, "SIGKILL", true);
      const saved = await readFile(record, "utf8").catch(() => undefined);
      if (saved) await signalFixtureProcess(JSON.parse(saved), "SIGKILL");
      await stopChild(wrapper);
    }
  }, 15_000);
});

async function runWrapped(script: string, environment: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, [path.join(dir, "processes", "wrapper.js")], {
    env: { ...process.env, ...environment, DEVFN_WRAPPED_COMMAND: JSON.stringify([process.execPath, "-e", script]), DEVFN_WRAPPER_DRAIN_MS: "500" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  child.send("start");
  const code = await new Promise<number | null>((resolve) => child.once("close", (exitCode) => resolve(exitCode)));
  return { code, output };
}

describe("process wrapper output", () => {
  it("keeps none of a command's output when asked to discard it, and still reports its exit", async () => {
    const seen = path.join(dir, "seen.json");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(${JSON.stringify(CONTROL_KEYS)}.filter((key) => key in process.env)));`
      + `process.stdout.write("unredactable-value"); process.stderr.write("unredactable-value"); process.exit(3)`;
    const discarded = await runWrapped(script, { DEVFN_REDACT_KEYS: "[]", DEVFN_DISCARD_OUTPUT: "1" });
    expect(discarded.code).toBe(3);
    expect(discarded.output).not.toContain("unredactable-value");
    expect(discarded.output).toContain("Output of this command is not kept");
    expect(JSON.parse(await readFile(seen, "utf8"))).toEqual([]);
  }, 30_000);

  it("keeps redacted output otherwise", async () => {
    const kept = await runWrapped('process.stdout.write(`token=${process.env.WRAPPED_TOKEN}`); process.exit(4)', { DEVFN_REDACT_KEYS: '["WRAPPED_TOKEN"]', WRAPPED_TOKEN: "wrapped-secret-5521" });
    expect(kept.code).toBe(4);
    expect(kept.output).toContain("token=");
    expect(kept.output).not.toContain("wrapped-secret-5521");
    expect(kept.output).not.toContain("Output of this command is not kept");
  }, 30_000);
});
