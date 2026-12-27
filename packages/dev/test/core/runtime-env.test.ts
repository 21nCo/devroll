import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { validateDevFnConfig } from "../../src/config/index.js";
import { DevFnOrchestrator, readReceipt, writeReceipt } from "../../src/core/index.js";
import { CaddyProxyController } from "../../src/proxy/index.js";

const failures = vi.hoisted(() => ({ unlink: undefined as string | undefined, rename: undefined as string | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      if (args[0] === failures.unlink) throw Object.assign(new Error("EACCES: runtime.env unlink refused"), { code: "EACCES" });
      return await actual.unlink(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (args[1] === failures.rename) throw Object.assign(new Error("EACCES: claim rename refused"), { code: "EACCES" });
      return await actual.rename(...args);
    },
  };
});

function configFor(output?: string) {
  return validateDevFnConfig({ version: 1, project: { id: "runtime-env-fixture" }, processes: {},
    profiles: { default: { processes: [] } }, ...(output ? { environmentOutputs: [{ path: output }] } : {}) });
}

async function withFixture(action: (fixture: { root: string; stateDir: string; orchestrator: DevFnOrchestrator }) => Promise<void>) {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "devfn-runtime-env-")));
  const root = path.join(parent, "checkout");
  try {
    await mkdir(root);
    await action({ root, stateDir: path.join(parent, "state"), orchestrator: new DevFnOrchestrator() });
  } finally {
    failures.unlink = undefined;
    failures.rename = undefined;
    await rm(parent, { recursive: true, force: true });
  }
}

const stablePath = (root: string, instanceId: string) => path.join(root, ".devfn", "receipts", `${instanceId}.json`);
const claimPath = (root: string, instanceId: string) => path.join(root, ".devfn", "receipts", "outputs", `${instanceId}.json`);

it("deletes the default runtime.env and clears both receipts on a clean stop, then writes it on the next start", async () => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const options = { config: configFor(), root, stateDir };
    const ready = await orchestrator.up(options);
    const file = path.join(ready.runtimeDir, "runtime.env");
    expect(ready.environmentOutputs).toEqual([file]);
    expect(await readFile(file, "utf8")).toContain(`DEVFN_INSTANCE_ID=${ready.instanceId}\n`);

    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped", environmentOutputs: [] });
    await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    for (const receipt of [stablePath(root, ready.instanceId), path.join(ready.runtimeDir, "receipt.json")]) {
      expect(JSON.parse(await readFile(receipt, "utf8"))).toMatchObject({ state: "stopped", environmentOutputs: [] });
    }

    expect(await orchestrator.up(options)).toMatchObject({ state: "ready", environmentOutputs: [file] });
    expect(await readFile(file, "utf8")).toContain(`DEVFN_INSTANCE_ID=${ready.instanceId}\n`);
    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped" });
  });
}, 30_000);

it("keeps the default file and its claim when teardown degrades before release", async () => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const options = { config: configFor(), root, stateDir };
    const ready = await orchestrator.up(options);
    const [file] = ready.environmentOutputs;
    const content = await readFile(file);
    const held = await readFile(claimPath(root, ready.instanceId));
    const remove = vi.spyOn(CaddyProxyController.prototype, "removeInstance").mockRejectedValueOnce(new Error("Fixture route removal failed"));
    try {
      expect(await orchestrator.down(options)).toMatchObject({ state: "degraded", environmentOutputs: [file] });
      expect(await readFile(file)).toEqual(content);
      expect(await readFile(claimPath(root, ready.instanceId))).toEqual(held);
    } finally { remove.mockRestore(); }
    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped", environmentOutputs: [] });
  });
}, 30_000);

it.each(["fixture.env", "exports/runtime.env"])("keeps a manifest's declared output %s across both down paths", async (output) => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const options = { config: configFor(output), root, stateDir };
    const ready = await orchestrator.up(options);
    const file = path.join(root, output);
    const content = await readFile(file);
    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped", environmentOutputs: [file] });
    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped", alreadyStopped: true });
    expect(await readFile(file)).toEqual(content);
    expect(await readReceipt(options.config, root, ready.instanceId)).toMatchObject({ state: "stopped", environmentOutputs: [file] });
  });
}, 30_000);

it.each([false, true])("cleans up a legacy stopped runtime on a second down (first unlink fails: %s)", async (failFirst) => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const config = configFor();
    const options = { config, root, stateDir };
    const ready = await orchestrator.up(options);
    const [file] = ready.environmentOutputs;
    const content = await readFile(file);
    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped" });
    const stopped = await readReceipt(config, root, ready.instanceId);
    if (!stopped) throw new Error("Missing stopped receipt");
    await rm(claimPath(root, ready.instanceId));
    await writeFile(file, content, { mode: 0o600 });
    await writeReceipt({ ...stopped, environmentOutputs: [file] });

    const legacyOptions = { ...options, stateDir: path.join(path.dirname(stateDir), "new-state") };
    if (failFirst) {
      failures.unlink = file;
      expect(await orchestrator.down(legacyOptions)).toMatchObject({
        state: "degraded", environmentOutputs: [file], cleanup: { errors: [expect.stringContaining("runtime.env unlink refused")] },
      });
      expect(await readReceipt(config, root, ready.instanceId)).toMatchObject({ state: "degraded", environmentOutputs: [file] });
      expect(await readFile(file)).toEqual(content);
      failures.unlink = undefined;
    }
    expect(await orchestrator.down(legacyOptions)).toMatchObject(failFirst ? { state: "stopped" } : { state: "stopped", alreadyStopped: true });
    await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readReceipt(config, root, ready.instanceId)).toMatchObject({ state: "stopped", environmentOutputs: [] });
  });
}, 30_000);

it.each(["separate", "hard link", "file symlink", "directory symlink"] as const)("leaves a sibling's runtime.env untouched (%s)", async (layout) => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const options = { config: configFor(), root, stateDir };
    const own = await orchestrator.up(options);
    const siblingOptions = { ...options, runtime: "sibling" };
    const sibling = await orchestrator.up(siblingOptions);
    const [file] = own.environmentOutputs;
    const [siblingFile] = sibling.environmentOutputs;
    const content = await readFile(siblingFile);
    const saved = `${own.runtimeDir}.saved`;
    if (layout === "directory symlink") {
      await rename(own.runtimeDir, saved);
      await symlink(sibling.runtimeDir, own.runtimeDir, "junction");
    } else if (layout !== "separate") {
      await rm(file);
      if (layout === "hard link") await link(siblingFile, file);
      else await symlink(siblingFile, file, "file");
    }
    try {
      expect(await orchestrator.down(options)).toMatchObject({ state: layout === "separate" ? "stopped" : "degraded" });
      expect(await readFile(siblingFile)).toEqual(content);
      if (layout !== "separate") expect(await readFile(file)).toEqual(content);
    } finally {
      if (layout === "directory symlink") {
        await rm(own.runtimeDir);
        await rename(saved, own.runtimeDir);
      } else if (layout !== "separate") await rm(file);
    }
    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped" });
    expect(await readFile(siblingFile)).toEqual(content);
    expect(await orchestrator.down(siblingOptions)).toMatchObject({ state: "stopped" });
  });
}, 30_000);

it.each(["unlink", "rename"] as const)("leaves the file and claim when %s fails, then finishes on a retry", async (operation) => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const options = { config: configFor(), root, stateDir };
    const ready = await orchestrator.up(options);
    const [file] = ready.environmentOutputs;
    const claim = claimPath(root, ready.instanceId);
    const [content, held] = await Promise.all([readFile(file), readFile(claim)]);
    failures[operation] = operation === "unlink" ? file : claim;
    try {
      expect(await orchestrator.down(options)).toMatchObject({
        state: "degraded", environmentOutputs: [file], cleanup: { errors: [expect.stringContaining(`${operation} refused`)] },
      });
      expect(await readFile(file)).toEqual(content);
      expect(await readFile(claim)).toEqual(held);
      expect(await readReceipt(options.config, root, ready.instanceId)).toMatchObject({ state: "degraded", environmentOutputs: [file] });
      expect(JSON.parse(await readFile(path.join(ready.runtimeDir, "receipt.json"), "utf8")))
        .toMatchObject({ state: "degraded", environmentOutputs: [file] });
    } finally { failures[operation] = undefined; }
    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped", environmentOutputs: [] });
    await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(claim, "utf8")).runtimeDirectory).toBeUndefined();
  });
}, 30_000);
