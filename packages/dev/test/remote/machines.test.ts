import { createHash, createHmac } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runMachineCommand, type MachineCommandContext } from "../../src/cli/machine.js";
import {
  listRegisteredMachines, MAX_MACHINE_LIFE_MS, readRegisteredMachine, registerMachine, withMachineRegistryLock,
  type RegisterMachineOptions,
} from "../../src/remote/machines.js";

const alias = "preview";
const host = "preview.example.test";
const endpoint = `[${host}]:2222`;
const algorithm = "ssh-ed25519";

function fakeHostKey(fill: number) {
  const algorithmBytes = Buffer.from(algorithm);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(algorithmBytes.length);
  const publicKeySize = Buffer.alloc(4);
  publicKeySize.writeUInt32BE(32);
  const blob = Buffer.concat([header, algorithmBytes, publicKeySize, Buffer.alloc(32, fill)]);
  const encoded = blob.toString("base64");
  const fingerprint = `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
  return { encoded, fingerprint, row: (name: string) => `${name} ${algorithm} ${encoded}` };
}

function hashedHost(name: string): string {
  const salt = Buffer.alloc(20, 1);
  const hash = createHmac("sha1", salt).update(name).digest("base64");
  return `|1|${salt.toString("base64")}|${hash}`;
}

describe.skipIf(process.getuid === undefined)("SSH machine registration", () => {
  const first = fakeHostKey(1);
  const second = fakeHostKey(2);
  const unrelated = fakeHostKey(3);
  let directory: string;
  let config: string;
  let knownHosts: string;
  let identity: string;
  let registry: string;
  let options: RegisterMachineOptions & { sshConfigPath: string };

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "devroll-machines-"));
    const stateDir = path.join(directory, "state");
    knownHosts = path.join(directory, "known_hosts");
    identity = path.join(directory, "test identity");
    registry = path.join(stateDir, "machines.json");
    options = { stateDir, name: "shop", provider: "ssh", sshHost: alias, sshConfigPath: path.join(directory, "ssh.conf"), isInUse: vi.fn(() => false) };
    config = [
      "Host *",
      "  User ignored-user",
      `Host ${alias}`,
      `  HostName = ${host.toUpperCase()}`,
      "  User test-user",
      "  Port 2222",
      `  IdentityFile "${identity}" # dedicated identity`,
      `  UserKnownHostsFile ${knownHosts}`,
      "  IdentitiesOnly yes",
      "",
    ].join("\n");
    await Promise.all([
      writeFile(options.sshConfigPath, config),
      writeFile(knownHosts, `${first.row(endpoint)}\n`),
      writeFile(identity, "test-identity-content", { mode: 0o600 }),
    ]);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("stores only pins and the identity path in a private registry and reads it without the SSH files", async () => {
    await writeFile(knownHosts, [
      unrelated.row(host),
      unrelated.row(`[${alias}]:2222`),
      unrelated.row(`[${host}]:2223`),
      unrelated.row(`${endpoint},!${endpoint}`),
      unrelated.row("[*.example.test]:2222"),
      first.row(`other.example.test,${endpoint}`),
      first.row(endpoint),
      second.row(hashedHost(endpoint)),
    ].join("\n"));
    const registered = await registerMachine(options);
    expect(registered).toEqual({
      provider: "ssh", name: "shop", sshHost: alias, host, user: "test-user", port: 2222,
      hostKey: [first.fingerprint, second.fingerprint].sort(), identity: { file: identity },
      maxLifeMs: MAX_MACHINE_LIFE_MS, signIn: "no", revision: expect.any(String),
    });
    expect((await stat(registry)).mode & 0o777).toBe(0o600);
    const raw = await readFile(registry, "utf8");
    expect(raw).not.toContain(first.encoded);
    expect(raw).not.toContain(second.encoded);
    expect(raw).not.toContain("test-identity-content");
    await Promise.all([rm(options.sshConfigPath), rm(knownHosts), rm(identity)]);
    await expect(readRegisteredMachine(options.stateDir, "shop")).resolves.toEqual(registered);
    await expect(readRegisteredMachine(options.stateDir, "missing")).resolves.toBeUndefined();
    await expect(listRegisteredMachines(options.stateDir)).resolves.toEqual([registered]);
  });

  it("defaults to SSH port 22 and accepts an explicit bounded lifetime", async () => {
    await writeFile(options.sshConfigPath, config.replace("  Port 2222\n", ""));
    await writeFile(knownHosts, `${first.row(host)}\n`);
    await expect(registerMachine({ ...options, maxLifeMs: 30_000, signIn: "no" })).resolves.toMatchObject({
      port: 22, maxLifeMs: 30_000, hostKey: [first.fingerprint], signIn: "no",
    });
  });

  it.each([
    { maxLifeMs: 0 },
    { maxLifeMs: 1.5 },
    { maxLifeMs: NaN },
    { maxLifeMs: Infinity },
    { maxLifeMs: MAX_MACHINE_LIFE_MS + 1 },
    { provider: "instabox" },
    { signIn: "yes" },
    { sshHost: "-F" },
    { name: "../../outside" },
  ])("rejects invalid registration options before creating state (%j)", async (overrides) => {
    await expect(registerMachine({ ...options, ...overrides })).rejects.toMatchObject({ code: "DEVFN_MACHINE_INVALID" });
    await expect(readdir(options.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    "ProxyCommand test-command",
    "ProxyJump other-host",
    "ForwardAgent yes",
    "IdentityAgent test-socket",
    "Include test-config",
    "Match exec test-command",
    "HostName other.example.test",
    "Host preview\n  User other-user",
  ])("refuses unsafe or ambiguous SSH configuration (%s)", async (entry) => {
    await writeFile(options.sshConfigPath, config + entry + "\n");
    await expect(registerMachine(options)).rejects.toMatchObject({ code: "DEVFN_MACHINE_INVALID" });
    await expect(listRegisteredMachines(options.stateDir)).resolves.toEqual([]);
  });

  it("refuses a wildcard-only alias and a nonliteral identity path", async () => {
    await writeFile(options.sshConfigPath, config.replace(`Host ${alias}`, "Host pre*"));
    await expect(registerMachine(options)).rejects.toThrow("literal Host stanza");
    await writeFile(options.sshConfigPath, config.replace(identity, "/test/%d/key"));
    await expect(registerMachine(options)).rejects.toThrow("literal absolute or ~/ path");
  });

  it("refuses unpinned, malformed, and revoked host keys", async () => {
    await writeFile(knownHosts, `@cert-authority ${first.row(endpoint)}\n${second.row(host)}\n`);
    await expect(registerMachine(options)).rejects.toThrow("No pinned SSH host key");
    await writeFile(knownHosts, `${endpoint} ${algorithm} test-key\n`);
    await expect(registerMachine(options)).rejects.toThrow("malformed public key");
    await writeFile(knownHosts, `${first.row(endpoint)}\n@revoked ${first.row("[*.example.test]:2222")}\n`);
    await expect(registerMachine(options)).rejects.toThrow("revoked key");
    await expect(listRegisteredMachines(options.stateDir)).resolves.toEqual([]);
  });

  it("checks state ownership modes and refuses malformed state or symlinks", async () => {
    await registerMachine(options);
    await chmod(registry, 0o644);
    await expect(listRegisteredMachines(options.stateDir)).rejects.toMatchObject({ code: "DEVFN_MACHINE_STATE" });
    await chmod(registry, 0o600);
    await writeFile(registry, '{"version":1,"machines":[{}]}\n');
    await expect(registerMachine(options)).rejects.toMatchObject({ code: "DEVFN_MACHINE_STATE" });
    await expect(readFile(registry, "utf8")).resolves.toBe('{"version":1,"machines":[{}]}\n');
    await rm(registry);
    await symlink(path.join(directory, "missing"), registry);
    await expect(listRegisteredMachines(options.stateDir)).rejects.toMatchObject({ code: "DEVFN_MACHINE_STATE" });
  });

  it("serializes claiming with replacement and leaves an in-use or unverifiable registration untouched", async () => {
    const original = await registerMachine(options);
    let claimedRevision: string | undefined;
    const isInUse = vi.fn(async (machine: typeof original) => {
      await expect(stat(path.join(options.stateDir, "machines.lock"))).resolves.toBeDefined();
      return claimedRevision === machine.revision;
    });
    const entered = Promise.withResolvers<void>();
    const publish = Promise.withResolvers<void>();
    const claim = withMachineRegistryLock(options.stateDir, async () => {
      const machine = await readRegisteredMachine(options.stateDir, options.name);
      entered.resolve();
      await publish.promise;
      claimedRevision = machine?.revision;
    });
    await entered.promise;
    const replacement = expect(registerMachine({ ...options, isInUse })).rejects.toMatchObject({ code: "DEVFN_MACHINE_IN_USE" });
    publish.resolve();
    await claim;
    await replacement;
    expect(isInUse).toHaveBeenCalledWith(original);
    await expect(registerMachine({ ...options, isInUse: () => { throw new Error("test-claims-unreadable"); } })).rejects.toMatchObject({ code: "DEVFN_MACHINE_IN_USE" });
    await expect(readRegisteredMachine(options.stateDir, "shop")).resolves.toEqual(original);
    const updated = await registerMachine({ ...options, maxLifeMs: 500 });
    expect(updated.revision).not.toBe(original.revision);
    expect(updated.maxLifeMs).toBe(500);
    await expect(readdir(options.stateDir)).resolves.toEqual(["machines.json"]);
  });

  it("preserves concurrent registrations and lists them by name", async () => {
    await Promise.all([registerMachine({ ...options, name: "z" }), registerMachine({ ...options, name: "a" })]);
    const machines = await listRegisteredMachines(options.stateDir);
    expect(machines.map(({ name }) => name)).toEqual(["a", "z"]);
    await expect(readdir(options.stateDir)).resolves.toEqual(["machines.json"]);
  });

  it.each(["text", "json"] as const)("keeps the identity path and host-key pins out of %s command output", async (mode) => {
    const output = { mode, info: vi.fn(), success: vi.fn(), table: vi.fn(), json: vi.fn() } satisfies MachineCommandContext["output"];
    const { stateDir, isInUse, ...registration } = options;
    const context = { stateDir, isInUse, output };
    await expect(runMachineCommand({ action: "register", ...registration }, context)).resolves.toBe(0);
    await expect(runMachineCommand({ action: "list" }, context)).resolves.toBe(0);
    const calls = JSON.stringify([...output.success.mock.calls, ...output.table.mock.calls, ...output.json.mock.calls]);
    expect(calls).toContain("shop");
    expect(calls).not.toContain(identity);
    expect(calls).not.toContain(first.fingerprint);
    expect(calls).not.toContain("hostKey");
    if (mode === "json") {
      const summary = { name: "shop", provider: "ssh", sshHost: alias, signIn: "no", maxLifeMs: MAX_MACHINE_LIFE_MS };
      expect(output.json.mock.calls).toEqual([[{ ok: true, machine: summary }], [{ ok: true, machines: [summary] }]]);
    }
  });
});
