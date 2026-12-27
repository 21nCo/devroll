import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

import { validateDevFnConfig } from "../../src/config/index.js";
import { listRuntimeReceipts, readReceipt, resolveInstanceIdentity } from "../../src/core/index.js";
import { defaultProxySettings, effectiveProxySettings, FilePortRegistry, proxyOwnerStatus, readLocalNameClaims } from "../../src/ports/index.js";
import { startedProcessBirthSignature } from "../../src/processes/index.js";
import { unsupportedProxy } from "../../src/proxy/bundled/compat.js";

it("attributes a legacy receipt, lease, local name and shared proxy using the old files", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "devfn-legacy-state-")));
  try {
    const config = validateDevFnConfig({ version: 1, project: { id: "fixture" }, profiles: { default: {} }, ports: { web: {} } });
    const projectId = config.project.id;
    const { instanceId } = await resolveInstanceIdentity(projectId, root);
    const invocationId = "test-invocation";
    const stateDir = path.join(root, "state");
    const runtimeDir = path.join(root, ".devfn", "instances", instanceId);
    const receipts = path.join(root, ".devfn", "receipts");
    await Promise.all([mkdir(runtimeDir, { recursive: true }), mkdir(receipts, { recursive: true }), mkdir(stateDir)]);
    const birthSignature = await startedProcessBirthSignature(process.pid);
    expect(birthSignature).toBeDefined();
    const owner = { pid: process.pid, birthSignature };
    const time = new Date().toISOString();
    const lease = { id: "test-lease", projectId, instanceId, invocationId, service: "web", protocol: "tcp", host: "127.0.0.1", port: 4100,
      state: "active", source: "exact", process: owner, createdAt: time, updatedAt: time };
    const receipt = { version: 1, projectId, instanceId, invocationId, profile: "default", state: "ready", root, runtimeDir,
      startedAt: time, updatedAt: time, allocations: [lease], processes: [], services: [], routes: [], urls: {}, environmentOutputs: [] };
    const claim = { hostname: "shop.localhost", instanceId, invocationId, holder: root };
    const files = new Map<string, unknown>([
      [path.join(runtimeDir, "receipt.json"), receipt],
      [path.join(receipts, `${instanceId}.json`), receipt],
      [path.join(stateDir, "registry.json"), { version: 1, revision: 1, allocations: [lease], invocations: [
        { id: invocationId, projectId, instanceId, profile: "default", state: "ready", ownerJournal: true,
          owners: [{ node: "web", process: owner }], createdAt: time, updatedAt: time },
      ] }],
      [path.join(stateDir, "local-names.json"), { version: 1, claims: [claim] }],
      [path.join(stateDir, "proxy-owner.json"), owner],
    ]);
    await Promise.all([...files].map(([file, value]) => writeFile(file, JSON.stringify(value))));

    await expect(readReceipt(config, root, instanceId)).resolves.toEqual(receipt);
    await expect(readReceipt(config, root, instanceId, "other")).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID" });
    await expect(listRuntimeReceipts(config, root)).resolves.toEqual([
      { runtime: "default", instanceId, state: "ready", profile: "default", updatedAt: time, attributed: true },
    ]);
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    await expect(registry.instanceServesPort(instanceId, lease.port)).resolves.toBe(true);
    await expect(registry.instanceServesPort("other", lease.port)).resolves.toBe(false);
    await expect(readLocalNameClaims(stateDir)).resolves.toEqual({ unreadable: false, claims: [claim] });
    await expect(registry.invocationMayRun(claim.invocationId)).resolves.toBe(true);
    await expect(proxyOwnerStatus(owner)).resolves.toBe("active");
    await expect(effectiveProxySettings(stateDir, {})).resolves.toMatchObject({ running: true, owner, settings: defaultProxySettings() });
    await expect(unsupportedProxy(stateDir)).resolves.toBeUndefined();
    await expect(unsupportedProxy(stateDir, { protocol: 2 })).resolves.toEqual({ protocol: 1, pid: owner.pid });
    for (const [file, value] of files) await expect(readFile(file, "utf8")).resolves.toBe(JSON.stringify(value));

    // A pre-identity owner still holds the proxy settings, without proving ownership.
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: owner.pid }));
    await expect(proxyOwnerStatus({ pid: owner.pid })).resolves.toBe("unverified");
    await expect(effectiveProxySettings(stateDir, {})).resolves.toMatchObject({ running: true, owner: { pid: owner.pid } });
    await rm(path.join(receipts, `${instanceId}.json`));
    await expect(readReceipt(config, root, instanceId)).resolves.toEqual(receipt);
  } finally { await rm(root, { recursive: true, force: true }); }
});
