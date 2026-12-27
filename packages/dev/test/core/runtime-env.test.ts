import { appendFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { validateDevFnConfig } from "../../src/config/index.js";
import { DevFnOrchestrator, readReceipt, resolveInstanceIdentity, runtimeDirectory, writeReceipt } from "../../src/core/index.js";
import { claimEnvironmentOutputs } from "../../src/core/outputs.js";
import { CaddyProxyController } from "../../src/proxy/index.js";

const failures = vi.hoisted(() => ({ unlink: undefined as string | undefined, rename: undefined as string | undefined,
  afterRename: undefined as ((target: Parameters<typeof rename>[1]) => Promise<void>) | undefined }));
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
      await actual.rename(...args);
      await failures.afterRename?.(args[1]);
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
    failures.afterRename = undefined;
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

it.each(["edit", "replacement", "sibling file"] as const)("keeps a changed default runtime.env (%s) and releases the claim", async (change) => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const options = { config: configFor(), root, stateDir };
    const ready = await orchestrator.up(options);
    const [file] = ready.environmentOutputs;
    const siblingOptions = { ...options, runtime: "sibling" };
    const sibling = change === "sibling file" ? await orchestrator.up(siblingOptions) : undefined;
    if (sibling) await rename(sibling.environmentOutputs[0], file);
    else if (change === "replacement") {
      await rename(file, file + ".saved");
      await writeFile(file, "USER_FILE=keep\n");
    } else await writeFile(file, (await readFile(file, "utf8")) + "USER_EDIT=keep\n");
    const changed = await readFile(file);

    expect(await orchestrator.down(options)).toMatchObject({
      state: "stopped", warnings: [expect.stringContaining("was changed and kept")],
    });
    expect(await readFile(file)).toEqual(changed);
    expect(JSON.parse(await readFile(claimPath(root, ready.instanceId), "utf8"))).not.toHaveProperty("runtimeDirectory");
    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped", alreadyStopped: true });
    expect(await readFile(file)).toEqual(changed);
    if (sibling) expect(await orchestrator.down(siblingOptions)).toMatchObject({ state: "stopped" });
  });
}, 30_000);

it.each(["missing", "different", "ambiguous"] as const)("keeps a legacy runtime.env with %s instance identity", async (identity) => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const options = { config: configFor(), root, stateDir };
    const ready = await orchestrator.up(options);
    const [file] = ready.environmentOutputs;
    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped" });
    const stopped = await readReceipt(options.config, root, ready.instanceId);
    if (!stopped) throw new Error("Missing stopped receipt");
    const claim = claimPath(root, ready.instanceId);
    if (identity === "different") {
      const legacy = JSON.parse(await readFile(claim, "utf8"));
      await writeFile(claim, JSON.stringify({ ...legacy, written: [] }));
    } else await rm(claim);
    const content = identity === "missing" ? "USER_FILE=keep\n" : "DEVFN_INSTANCE_ID=other-instance\n" +
      (identity === "ambiguous" ? `DEVFN_INSTANCE_ID=${ready.instanceId}\n` : "");
    await writeFile(file, content);
    await writeReceipt({ ...stopped, environmentOutputs: [file] });

    expect(await orchestrator.down(options)).toMatchObject({
      state: "stopped", alreadyStopped: true, warnings: [expect.stringContaining("was changed and kept")],
    });
    expect(await readFile(file, "utf8")).toBe(content);
  });
}, 30_000);

it.each(["unchanged", "edited", "backdated edit", "missing startup timestamp"] as const)("handles a legacy runtime.env that is %s", async (scenario) => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const options = { config: configFor(), root, stateDir };
    const ready = await orchestrator.up(options);
    const [file] = ready.environmentOutputs;
    const legacy: Partial<typeof ready> = { ...ready };
    delete legacy.runtime;
    if (scenario === "missing startup timestamp") delete legacy.updatedAt;
    await rm(claimPath(root, ready.instanceId));
    for (const receipt of [stablePath(root, ready.instanceId), path.join(ready.runtimeDir, "receipt.json")]) {
      await writeFile(receipt, JSON.stringify(legacy));
    }

    const original = await readFile(file, "utf8");
    expect(original).toContain(`DEVFN_INSTANCE_ID=${ready.instanceId}\n`);
    let expected = original;
    if (scenario === "edited" || scenario === "backdated edit") {
      const { atime, mtime } = await lstat(file);
      // Past the kernel tick by which a file's timestamp can lag the clock.
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Date.parse(ready.updatedAt) + 50));
      const edit = "USER_SETTING=keep\n";
      await appendFile(file, edit);
      if (scenario === "backdated edit") await utimes(file, atime, mtime);
      expected += edit;
    }

    const down = await orchestrator.down(options);
    expect(down.state).toBe("stopped");
    if (scenario === "unchanged") {
      expect(down.warnings).toBeUndefined();
      await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(down.warnings).toEqual([`Environment output ${file} was changed and kept.`]);
      expect(await readFile(file, "utf8")).toBe(expected);
    }
  });
}, 30_000);

it.each([
  { priorReceipt: false, settled: false, command: "down" },
  { priorReceipt: true, settled: false, command: "down" },
  { priorReceipt: true, settled: true, command: "down" },
  { priorReceipt: true, settled: false, command: "up" },
] as const)("recovers an interrupted default write with $command (prior receipt: $priorReceipt, settled journal: $settled)", async ({ priorReceipt, settled, command }) => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const options = { config: configFor(), root, stateDir };
    const identity = await resolveInstanceIdentity(options.config.project.id, root);
    if (priorReceipt) {
      await orchestrator.up(options);
      expect(await orchestrator.down(options)).toMatchObject({ state: "stopped", environmentOutputs: [] });
    }
    const file = path.join(runtimeDirectory(options.config, root, identity.instanceId), "runtime.env");
    const journal = claimPath(root, identity.instanceId);
    const claim = await claimEnvironmentOutputs(options.config, root, identity, stateDir);
    const snapshots: { afterRename?: Buffer } = {};
    failures.afterRename = async (target) => {
      if (target === file) snapshots.afterRename = await readFile(journal);
    };
    await claim.writeDefault(`DEVFN_INSTANCE_ID=${identity.instanceId}\n`, 0o600);
    failures.afterRename = undefined;
    const { afterRename } = snapshots;
    if (!afterRename) throw new Error("Missing journal at runtime.env rename");
    expect(JSON.parse(afterRename.toString()).pending).toEqual([expect.objectContaining({ target: file })]);
    if (!settled) await writeFile(journal, afterRename);

    if (command === "up") {
      const declared = { ...options, config: configFor("exports/app.env") };
      expect(await orchestrator.up(declared)).toMatchObject({ state: "ready" });
      await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await orchestrator.down(declared)).toMatchObject({ state: "stopped" });
    } else {
      expect(await orchestrator.down(options)).toMatchObject({ state: "stopped", alreadyStopped: true });
      await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(JSON.parse(await readFile(journal, "utf8"))).not.toHaveProperty("runtimeDirectory");
    }
  });
}, 30_000);

it.each([false, true])("uses the current declaration only for the path it names (same path: %s)", async (samePath) => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const options = { config: configFor(), root, stateDir };
    const ready = await orchestrator.up(options);
    const [file] = ready.environmentOutputs;
    const content = await readFile(file);
    const changed = { ...options, config: configFor(samePath ? path.relative(root, file) : "exports/app.env") };

    expect(await orchestrator.down(changed)).toMatchObject({ state: "stopped", environmentOutputs: samePath ? [file] : [] });
    if (samePath) expect(await readFile(file)).toEqual(content);
    else await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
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

it.each([
  { scenario: "unchanged", edit: false, failFirst: false },
  { scenario: "unlink initially fails", edit: false, failFirst: true },
  { scenario: "edited before the old stop", edit: true, failFirst: false },
])("handles a stopped legacy runtime on a second down ($scenario)", async ({ edit, failFirst }) => {
  await withFixture(async ({ root, stateDir, orchestrator }) => {
    const config = validateDevFnConfig({
      ...configFor(),
      processes: { app: { adapter: "command", command: [process.execPath, "-e", "setInterval(() => {}, 1000)"] } },
      profiles: { default: { processes: ["app"] } },
    });
    const options = { config, root, stateDir };
    const ready = await orchestrator.up(options);
    const [file] = ready.environmentOutputs;
    const content = await readFile(file);
    await rm(claimPath(root, ready.instanceId));
    if (edit) await appendFile(file, "USER_SETTING=keep\n");
    await writeReceipt({ ...ready, environmentOutputs: [] });
    expect(await orchestrator.down(options)).toMatchObject({ state: "stopped" });
    const stopped = await readReceipt(config, root, ready.instanceId);
    if (!stopped) throw new Error("Missing stopped receipt");
    await writeReceipt({ ...stopped, environmentOutputs: [file] });

    const legacyOptions = { ...options, stateDir: path.join(path.dirname(stateDir), "new-state") };
    if (edit) {
      expect(await orchestrator.down(legacyOptions)).toMatchObject({
        state: "stopped", alreadyStopped: true, warnings: [`Environment output ${file} was changed and kept.`],
      });
      expect(await readFile(file, "utf8")).toBe(content.toString("utf8") + "USER_SETTING=keep\n");
      return;
    }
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
