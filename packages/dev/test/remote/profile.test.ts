import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadDevFnConfig, validateDevFnConfig, type DevFnConfig } from "../../src/config/index.js";
import { localRouteHostname } from "../../src/core/endpoints.js";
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

  async function preflight(names: Record<string, string> = { web: "example" }, runtime?: string) {
    const identity = await resolveInstanceIdentity(config.project.id, root, runtime);
    const localHostname = localRouteHostname(config.hostnames!.web!, "web", config.project.id, identity.instanceId);
    const preview = await remoteProfile(config, root, path.join(root, "devroll.config.json"), undefined, names, identity);
    return { ...preview, localHostname };
  }

  it("leaves a checkout without a remote receipt to the normal local commands", async () => {
    await expect(findRemoteRuntime(root)).resolves.toBeNull();
  });

  it("derives a sibling of the requested local name and passes the assigned port to one native process", async () => {
    const plan = await preflight();
    expect(plan.names).toEqual({ web: "example" });
    expect(plan.config.hostnames!.web!.name).toBe("example-remote");
    expect(plan.readinessPath).toBe("/health?deep=1");
    expect(plan.readinessStatus).toBe(200);
    expect(plan.restartOn).toEqual(new Set(["devroll.config.json", "package-lock.json", "package.json", "settings.json"]));
    expect(plan.build(50123)).toMatchObject({ argv: ["node", "preview.mjs"], cwd: ".", env: { PORT: "50123" }, port: 50123 });
  });

  it("keeps the generated local hostname's hash in the remote sibling", async () => {
    const preview = await preflight({});
    expect(preview.localHostname).toMatch(/^web-o-[0-9a-f]{20}\.localhost$/);
    expect(preview.config.hostnames!.web!.name).toBe(preview.localHostname.replace(/\.localhost$/, "-remote"));
  });

  it("takes the whole remote hostname from the profile and retains it when reloading the saved names", async () => {
    const manifest = validateDevFnConfig({
      ...config, profiles: { default: { ...config.profiles.default, remote: {
        ...config.profiles.default!.remote, name: "review.dev.localhost",
      } } },
    });
    expect(manifest.profiles.default!.remote).toMatchObject({ name: "review.dev" });
    config = manifest;
    const start = await preflight({ "": "example" }, "on-host");
    const reconnect = await preflight(start.names, "on-host");
    expect(start.config.hostnames!.web!.name).toBe("review.dev");
    expect(reconnect.config.hostnames!.web!.name).toBe("review.dev");
  });

  it("validates the name with the existing DNS rules", () => {
    expect(() => validateDevFnConfig({
      ...config, profiles: { default: { ...config.profiles.default, remote: {
        ...config.profiles.default!.remote, name: "Invalid Name",
      } } },
    })).toThrow("profiles.default.remote.name must be lowercase DNS labels");
  });

  it.each(["shop", "api.shop.localhost"])("refuses a remote name that overlaps a manifest local name (%s)", async (name) => {
    await writeFile(path.join(root, "devroll.config.json"), JSON.stringify({
      ...config, hostnames: { web: { target: "app", name: "shop", tls: "internal" } },
      profiles: { default: { ...config.profiles.default, remote: { ...config.profiles.default!.remote, name } } },
    }));
    await expect(loadDevFnConfig({ cwd: root })).rejects.toThrow("shop.localhost is a local address for this project");
  });

  it("checks the resolved name against the local override again at start", async () => {
    config.profiles.default!.remote = Object.assign(config.profiles.default!.remote!, { name: "example" });
    await expect(preflight()).rejects.toThrow("example.localhost is a local address for this project");
  });

  it("refuses even a default remote name when the project uses it locally", async () => {
    config.profiles.other = { processes: ["web"], proxy: true };
    config.hostnames!.other = { target: "app", name: "example-remote", profiles: ["other"] };
    await expect(preflight()).rejects.toThrow("example-remote.localhost is a local address for this project");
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
