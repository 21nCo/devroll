import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { validateDevFnConfig, type DevFnConfig } from "../../src/config/index.js";
import { resolveInstanceIdentity } from "../../src/core/identity.js";
import { findRemoteRuntime } from "../../src/core/runtime.js";
import { remoteProfile, REMOTE_HEARTBEAT_TIMEOUT_MS } from "../../src/remote/profile.js";

describe("remote profile preflight", () => {
  let root: string;
  let config: DevFnConfig;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "devroll-remote-profile-"));
    await Promise.all([
      writeFile(path.join(root, "package.json"), '{"name":"preview-fixture","version":"1.0.0"}'),
      writeFile(path.join(root, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}'),
      writeFile(path.join(root, "devroll.config.json"), "{}"),
    ]);
    config = validateDevFnConfig({
      version: 1,
      project: { id: "preview-fixture" },
      ports: { app: { env: "PORT" } },
      processes: { web: { adapter: "command", command: ["node", "preview.mjs"], ports: ["app"],
        health: { type: "http", port: "app", path: "/health?deep=1" } } },
      hostnames: { web: { target: "app", tls: "internal" } },
      profiles: { default: { processes: ["web"], proxy: true,
        remote: { process: "web", port: "app", install: "frozen-lockfile", restartOn: ["settings.json"] } } },
    });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  async function preflight() {
    const identity = await resolveInstanceIdentity(config.project.id, root);
    return remoteProfile(config, root, path.join(root, "devroll.config.json"), undefined, { web: "example" }, identity);
  }

  it("leaves a checkout without a remote receipt to the normal local commands", async () => {
    await expect(findRemoteRuntime(root)).resolves.toBeNull();
  });

  it("uses the existing local name and passes the assigned remote port to one native process", async () => {
    const plan = await preflight();
    expect(plan.names).toEqual({ web: "example" });
    expect(plan.readinessPath).toBe("/health?deep=1");
    expect(plan.readinessStatus).toBe(200);
    expect(plan.restartOn).toEqual(new Set(["devroll.config.json", "package-lock.json", "package.json", "settings.json"]));
    expect(plan.build(50123)).toMatchObject({ argv: ["node", "preview.mjs"], cwd: ".", env: { PORT: "50123" }, port: 50123 });
  });

  it("uses a configured readiness timeout for startup without altering the heartbeat timeout", async () => {
    const web = config.processes!.web!;
    web.health = { type: "http", port: "app", path: "/health", timeoutMs: 9_000 };
    expect((await preflight()).startupReadinessTimeoutMs).toBe(9_000);
    expect(REMOTE_HEARTBEAT_TIMEOUT_MS).toBe(1_600);
  });

  it.each([
    ["inherited credentials", (value: DevFnConfig) => { value.processes!.web!.envAllowlist = ["PREVIEW_SECRET"]; }],
    ["plain HTTP instead of local HTTPS", (value: DevFnConfig) => { value.hostnames!.web!.tls = "off"; }],
    ["an extra process", (value: DevFnConfig) => {
      value.processes!.extra = { adapter: "command", command: ["node", "other.mjs"] };
      value.profiles.default!.processes = ["web", "extra"];
    }],
  ] as const)("refuses %s before any machine is opened", async (_reason, change) => {
    change(config);
    await expect(preflight()).rejects.toMatchObject({ code: "DEVFN_REMOTE_UNSUPPORTED", message: expect.stringContaining("Run devroll up locally.") });
  });
});
