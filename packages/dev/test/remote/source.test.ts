import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { manifestDigest } from "@runfn/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareRemoteSource, excludedRemoteReplayPaths, readRemoteSource, remoteWatchFilter, type RemoteSourceGit } from "../../src/remote/source.js";
import { createRemoteSourceSync } from "../../src/remote/sync.js";
import { registerTunnelBinding } from "../../src/proxy/tunnel/state.js";
import { fixtureBinding } from "../proxy/fixtures/tunnel.js";

function nul(paths: readonly string[]): Buffer {
  return Buffer.from(paths.length ? `${paths.join("\0")}\0` : "");
}

function gitView(view: { tracked?: string[]; untracked?: string[]; ignored?: string[] }): RemoteSourceGit {
  return async (_root, args) => {
    expect(args[0]).toBe("ls-files");
    if (args.includes("--cached") && args.includes("--ignored")) {
      expect(args).toContain("--exclude-standard");
      return nul(view.ignored ?? []);
    }
    if (args.includes("--cached")) return nul(view.tracked ?? []);
    expect(args).toContain("--others");
    expect(args).toContain("--exclude-standard");
    return nul(view.untracked ?? []);
  };
}

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "devroll-remote-source-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("checks the current Git ignores for replay even after a path is deleted or remains tracked", async () => {
  execFileSync("git", ["init", "--quiet", root]);
  await put("notes.txt", "test notes");
  execFileSync("git", ["-C", root, "add", "notes.txt"]);
  await put(".gitignore", "notes.txt\nmissing.txt\n");
  await expect(excludedRemoteReplayPaths(root, ["notes.txt", "missing.txt", "app.js"]))
    .resolves.toEqual(["notes.txt", "missing.txt"]);
});

async function put(relative: string, text: string | Buffer): Promise<void> {
  const dest = path.join(root, relative);
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, text);
}

it("ignores output, nested runtime state and Git exclusions without hiding sibling source edits", async () => {
  execFileSync("git", ["init", "--quiet", root]);
  await put(".gitignore", "*.log\n");
  const change = await remoteWatchFilter(root, "./src/runtime/");
  for (const file of ["src/runtime/receipt.json", "src/node_modules/pkg", "app/dist/file.js",
    "app/.next/index.js", "app/coverage/site.html", "app/events.log"]) {
    expect(change(file)).toBe(false);
  }
  expect(change("src/main.ts")).toBe(true);
  expect(change("app/.gitignore")).toBe(true);
  expect(change(".git/index")).toBe(true);
  await put(".gitignore", "");
  expect(change(".gitignore")).toBe(true);
  expect(change("app/events.log")).toBe(true);
});

describe("readRemoteSource", () => {
  it("reports the size of an initial tree over RunFn's byte limit", async () => {
    await put("first.bin", "a");
    await put("second.bin", "");
    await truncate(path.join(root, "second.bin"), 64 * 1024 * 1024 + 1);
    await expect(readRemoteSource(root, { git: gitView({ tracked: ["first.bin", "second.bin"] }) }))
      .rejects.toThrow("has 67108866 bytes, exceeding the RunFn limit of 67108864 bytes per transfer");
  });

  it("allows a small incremental transfer when the resulting tree exceeds the initial copy limit", async () => {
    const large = "large.bin";
    const extra = "extra.bin";
    await put(large, "");
    await truncate(path.join(root, large), 64 * 1024 * 1024);
    const previous = await readRemoteSource(root, { git: gitView({ tracked: [large] }) });
    await put(extra, "new content");
    const current = await readRemoteSource(root, { git: gitView({ tracked: [large, extra] }), incremental: true });
    const delta = compareRemoteSource(previous, current);
    expect(delta.updates.map(({ path }) => path)).toEqual([extra]);
    expect(delta.deletes).toEqual([]);
  });

  it("reports the number of files over RunFn's initial transfer entry limit", async () => {
    const names = Array.from({ length: 10_001 }, (_, index) => `file-${index}.txt`);
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(path.join(root, "src"));
    for (const name of names) writeFileSync(path.join(root, "src", name), "");
    const error = await readRemoteSource(root, { git: gitView({ tracked: names.map((name) => `src/${name}`) }) }).then(() => undefined, (error: Error) => error);
    expect(error?.message).toContain("has 10001 files, exceeding the RunFn limit of 10000 entries per transfer");
  });

  it.each([true, false])("keeps an arbitrarily named registered credential local (tracked: %s)", async (tracked) => {
    execFileSync("git", ["init", "--quiet", root]);
    const file = "random-name.json";
    const credentials = path.join(root, file);
    const stateDir = path.join(root, ".devfn");
    await writeFile(credentials, '{"TunnelSecret":"test-tunnel-secret"}', { mode: 0o600 });
    if (tracked) execFileSync("git", ["-C", root, "add", "--", file]);
    await put("app.js", "public");
    const stagedPaths = [...(await readRemoteSource(root, { stateDir })).files.keys()];
    expect(stagedPaths).toContain(file);
    await registerTunnelBinding(stateDir, fixtureBinding(root, credentials));
    expect([...(await readRemoteSource(root, { stateDir })).files.keys()]).toEqual(["app.js"]);
    await expect(excludedRemoteReplayPaths(root, stagedPaths, { stateDir })).resolves.toEqual([file]);
  });
  it("combines working-tree bytes, untracked files and ignores, and excludes tracked state", async () => {
    const denied = [
      ".git", "site/.env.example", ".dev.vars.local", "site/.npmrc", "tls/server.pem",
      "site/id_ed25519", "site/github-token.json", "site/node_modules/dep/index.js",
      "site/.iterbar/feedback.json",
      ".devfn/receipt.json", "local/run/receipt.json",
    ];
    await Promise.all(denied.map((name) => put(name, "test-private-data")));
    await put("local/run-notes.md", "public notes");
    await put("tracked.txt", "dirty contents");
    await put("untracked.txt", "new contents");
    await put("ignored-tracked.txt", "excluded by an ignore rule");
    const source = await readRemoteSource(root, {
      runtimeDir: "./local/run/",
      git: gitView({
        tracked: ["missing.txt", "tracked.txt", "ignored-tracked.txt", ...denied],
        untracked: ["untracked.txt", "local/run-notes.md", "site/.svelte-kit/generated.js", "dist/chunk.js"],
        ignored: ["ignored-tracked.txt"],
      }),
    });
    expect([...source.files.keys()]).toEqual(["local/run-notes.md", "tracked.txt", "untracked.txt"]);
    expect(Buffer.from(source.files.get("tracked.txt")!.bytes).toString()).toBe("dirty contents");
    expect(source.digest).toBe(manifestDigest([...source.files.values()].reverse()));
  });

  it("rejects tracked output-like paths with a capped list and keeps credential and runtime paths private", async () => {
    const outputFiles = Array.from({ length: 11 }, (_, index) => `src/build/entry-${String(index).padStart(2, "0")}.ts`);
    const git = gitView({
      tracked: [...outputFiles, "src/build/credentials.json", "dist/runtime/receipt.json"],
      untracked: ["out/untracked.js"],
    });
    const failure = await readRemoteSource(root, { git, runtimeDir: "dist/runtime" }).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    const { message } = failure as Error;
    expect(message).toContain("excludes 11 tracked file(s)");
    expect(message).toContain("src/build/entry-09.ts");
    expect(message).toContain("Move required source");
    for (const hidden of ["entry-10.ts", "credentials.json", "receipt.json", "untracked.js"]) {
      expect(message).not.toContain(hidden);
    }
  });

  it("reports add, change, rename, deletion, and executable mode changes", async () => {
    const tracked = ["a.txt", "delete.txt", "old.txt", "run.sh", "stable.txt"];
    for (const name of tracked) await put(name, `public ${name}`);
    const before = await readRemoteSource(root, { git: gitView({ tracked }) });
    await put("a.txt", "edited");
    await put("addition.txt", "new");
    await put("new.txt", "public old.txt");
    await chmod(path.join(root, "run.sh"), 0o700);
    await rm(path.join(root, "delete.txt"));
    await rm(path.join(root, "old.txt"));
    const after = await readRemoteSource(root, { git: gitView({ tracked, untracked: ["new.txt", "addition.txt"] }) });

    const delta = compareRemoteSource(before, after);
    expect(delta.updates.map(({ path, executable }) => [path, executable])).toEqual([
      ["a.txt", false], ["addition.txt", false], ["new.txt", false], ["run.sh", true],
    ]);
    expect(delta.deletes).toEqual(["delete.txt", "old.txt"]);
    expect(delta.changedPaths).toEqual(["a.txt", "addition.txt", "delete.txt", "new.txt", "old.txt", "run.sh"]);
    expect(before.digest).not.toBe(after.digest);
  });

  it.each<[string, () => string]>([
    ["GitHub classic", () => ["ghp", "x".repeat(36)].join("_")],
    ["GitHub fine-grained", () => ["github", "pat", "z".repeat(22), "x".repeat(59)].join("_")],
    ["npm", () => ["npm", "x".repeat(36)].join("_")],
    ["AWS access ID", () => ["AK", "IA", "X".repeat(16)].join("")],
    ["AWS temporary ID", () => ["AS", "IA", "X".repeat(16)].join("")],
    ["AWS labeled secret", () => ["AWS_SECRET_ACCESS_KEY=", "x".repeat(40)].join("")],
    ["Slack token", () => ["xoxb", "0".repeat(12), "1".repeat(12), "x".repeat(24)].join("-")],
    ["Slack app token", () => ["xapp", "1", "A000TEST", "0".repeat(12), "x".repeat(24)].join("-")],
    ["Slack webhook", () => ["https://hooks.slack.com", "services", "T000TEST", "B000TEST", "x".repeat(24)].join("/")],
    ["Stripe secret", () => ["sk", "test", "x".repeat(24)].join("_")],
    ["Stripe restricted", () => ["rk", "live", "x".repeat(24)].join("_")],
    ["Stripe webhook", () => ["whsec", "x".repeat(32)].join("_")],
    ["PEM header", () => ["-----BEGIN", "OPENSSH", "PRIVATE KEY-----", "\nTEST"].join(" ")],
  ])("refuses the %s form without exposing its value", async (_label, makeValue) => {
    const value = makeValue();
    await put("blob.bin", Buffer.concat([Buffer.from([0, 0xff]), Buffer.from(`"${value}"`)]));
    await expect(readRemoteSource(root, { git: gitView({ tracked: ["blob.bin"] }) }))
      .rejects.toThrow(/^Remote source contains credential-like content\. Run devroll up to start locally\.$/);
  });

  it("includes code that handles secrets and publishes no token hidden in a filename", async () => {
    await put("secrets.ts", "export const credentialName = 'API_TOKEN';");
    const normal = await readRemoteSource(root, { git: gitView({ tracked: ["secrets.ts"] }) });
    expect(normal.files.size).toBe(1);
    const name = [Array.from("gho").join(""), "x".repeat(36)].join("_") + ".txt";
    await put(name, "public bytes with a private filename");
    await expect(readRemoteSource(root, { git: gitView({ tracked: [name] }) }))
      .rejects.toThrow(/^Remote source contains a credential path\. Run devroll up to start locally\.$/);
  });

  it("refuses links including links through an ancestor and portable path aliases", async () => {
    await put("real/file.txt", "public");
    await symlink("real/file.txt", path.join(root, "link"));
    await symlink("real", path.join(root, "linked-dir"), "dir");
    for (const name of ["link", "linked-dir/file.txt", "../escape.txt", "a\\b.txt", "CON"]) {
      await expect(readRemoteSource(root, { git: gitView({ tracked: [name] }) })).rejects.toThrow();
    }
    await expect(readRemoteSource(path.join(root, "linked-dir"), { git: gitView({ tracked: ["file.txt"] }) }))
      .rejects.toThrow("checkout is missing or is a link");
  });

  it("rejects a file changed during the second Git listing", async () => {
    await put("tracked.txt", "before");
    const listing = gitView({ tracked: ["tracked.txt"] });
    let rounds = 0;
    const git: RemoteSourceGit = async (cwd, args, signal) => {
      if (args.includes("--cached") && !args.includes("--ignored") && ++rounds === 2) {
        await put("tracked.txt", "different length");
      }
      return listing(cwd, args, signal);
    };
    await expect(readRemoteSource(root, { git })).rejects.toThrow("changed during the scan");
  });

  it("marks a scan racing a save as pending and schedules another scan without disconnecting", async () => {
    await put("tracked.txt", "before");
    const listing = gitView({ tracked: ["tracked.txt"] });
    let rounds = 0;
    const git: RemoteSourceGit = async (cwd, args, signal) => {
      if (args.includes("--cached") && !args.includes("--ignored") && ++rounds === 2) await put("tracked.txt", "after");
      return listing(cwd, args, signal);
    };
    const events: string[] = [];
    const sync = createRemoteSourceSync({
      workspace: { status: async () => { throw new Error("Unexpected source status"); }, apply: async () => { throw new Error("Unexpected apply"); } },
      readSource: () => readRemoteSource(root, { git }), loadState: async () => undefined, saveState: async () => {},
      onInvalidated: (event) => events.push(event), onError: () => events.push("disconnected"),
    });
    await expect(sync.sync()).rejects.toThrow("changed during the scan");
    expect(events).toEqual(["change"]);
    await sync.close();
  });

  it("rejects a candidate set that changes during the scan and invalid UTF-8 path data", async () => {
    const view = { tracked: ["tracked.txt"], untracked: [] as string[] };
    const listing = gitView(view);
    let rounds = 0;
    const git: RemoteSourceGit = async (cwd, args, signal) => {
      if (args.includes("--cached") && !args.includes("--ignored") && ++rounds === 2) view.untracked.push("new.txt");
      return listing(cwd, args, signal);
    };
    await expect(readRemoteSource(root, { git })).rejects.toThrow("Git file selection changed");
    await expect(readRemoteSource(root, { git: async () => Buffer.from([0xff, 0]) }))
      .rejects.toThrow();
  });
});
