import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as cliDaemon from "@iterbar/cli/daemon";
import * as cliStore from "@iterbar/cli/store";
import * as core from "@iterbar/core";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  readonly version: string;
  readonly exports: Record<string, unknown>;
  readonly bin: Record<string, string>;
  readonly dependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};
const versionOf = (path: string) => (JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as { version: string }).version;

/** A built entry of this package (the test script builds it first), as a URL TypeScript does not resolve. */
const built = (file: string) => new URL(`../dist/${file}`, import.meta.url).href;

/** Every export of a module namespace, by name. */
const entries = (namespace: object) => Object.fromEntries(Object.entries(namespace));

describe("the iterbar package", () => {
  it("exports @iterbar/core as its root entry, every binding the same object", async () => {
    const bare = (await import(built("index.js"))) as Record<string, unknown>;
    expect(Object.keys(bare).sort()).toEqual(Object.keys(core).sort());
    expect(entries(bare)).toEqual(entries(core));
    for (const name of Object.keys(core)) expect(bare[name]).toBe((core as Record<string, unknown>)[name]);
  });

  it("keeps iterbar/store and iterbar/daemon as the CLI's store and daemon", async () => {
    const store = (await import(built("store.js"))) as typeof cliStore;
    const daemon = (await import(built("daemon.js"))) as typeof cliDaemon;
    expect(Object.keys(store).sort()).toEqual(Object.keys(cliStore).sort());
    expect(Object.keys(daemon).sort()).toEqual(Object.keys(cliDaemon).sort());
    expect(store.openFeedbackStore).toBe(cliStore.openFeedbackStore);
    expect(daemon.startDaemon).toBe(cliDaemon.startDaemon);
  });

  it("has exactly the root, store, daemon and manifest entries and the iterbar command", () => {
    expect(Object.keys(manifest.exports).sort()).toEqual([".", "./daemon", "./package.json", "./store"]);
    expect(manifest.bin).toEqual({ iterbar: "./bin/iterbar.mjs" });
  });

  it("installs only the contracts: the CLI is an optional peer, never a dependency", () => {
    expect(manifest.dependencies).toEqual({ "@iterbar/core": "workspace:*" });
    expect(manifest.peerDependencies).toEqual({ "@iterbar/cli": "workspace:^" });
    expect(manifest.peerDependenciesMeta).toEqual({ "@iterbar/cli": { optional: true } });
  });

  it("has the version of @iterbar/core and @iterbar/cli", () => {
    expect(versionOf("../../core/package.json")).toBe(manifest.version);
    expect(versionOf("../../cli/package.json")).toBe(manifest.version);
  });
});
