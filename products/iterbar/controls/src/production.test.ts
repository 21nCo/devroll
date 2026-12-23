// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PAGE_API_GLOBAL } from "@iterbar/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as development from "./index.js";
import * as production from "./production.js";
import { DEV_CONTROLS_REGISTRY_MARKER } from "./registry.js";

const PACKAGE_DIR = join(import.meta.dirname, "..");

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[PAGE_API_GLOBAL];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("iterbar.controls.registry.v1")];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("iterbar.variants.registry.v1")];
});

describe("the production module", () => {
  it("has the same exports as the package entry", () => {
    expect(Object.keys(production).sort()).toEqual(Object.keys(development).sort());
  });

  it("registers nothing, calls no handler and installs no page global", () => {
    const action = vi.fn();
    const source = vi.fn();
    const unregisterAction = production.registerDevControl({ id: "inbox.add", label: "Add", kind: "action" }, action);
    const unregisterValue = production.registerDevControl({ id: "inbox.count", label: "Count", kind: "value" }, source);
    expect(unregisterAction).toBeTypeOf("function");
    expect(unregisterAction()).toBeUndefined();
    unregisterValue();
    expect(action).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
    expect(PAGE_API_GLOBAL in globalThis).toBe(false);
    expect(Object.getOwnPropertySymbols(globalThis).map(String)).not.toContain(`Symbol(${DEV_CONTROLS_REGISTRY_MARKER})`);
  });

  it("gives a registry with every public member of the development registry", () => {
    const members = Object.getOwnPropertyNames(development.DevControlsRegistry.prototype).filter((name) => name !== "constructor");
    const registry = new production.DevControlsRegistry() as unknown as Record<string, unknown>;
    for (const name of [...members, "api"]) expect(registry[name], name).toBeTypeOf(name === "api" ? "object" : "function");
    expect(Object.keys(registry.api as object).sort()).toEqual(Object.keys(development.createDevControlsRegistry().api).sort());
    expect(production.getDevControlsRegistry().getSnapshot()).toEqual({ controls: [], log: [] });
  });

  it("takes a time control without a handler, as the development registry does", () => {
    const unregister = production.getDevControlsRegistry().register({ id: "clock", label: "Clock", kind: "time" });
    unregister();
    expect(production.registerDevControl({ id: "clock", label: "Clock", kind: "time" })()).toBeUndefined();
    expect(production.getDevControlsRegistry().api.list()).toEqual([]);
  });

  it("keeps no controls config and installs no config global", async () => {
    production.setDevControlsConfig({ presets: [{ id: "busy", label: "Busy", steps: [{ control: "a" }] }], groups: ["Inbox"], shortcut: "Alt+D" });
    expect(Object.getOwnPropertySymbols(globalThis)).not.toContain(production.DEV_CONTROLS_CONFIG_KEY);
    const registry = production.getDevControlsRegistry();
    expect(registry.api.presets()).toEqual([]);
    expect(registry.api.groups()).toEqual([]);
    expect(registry.api.shortcut()).toBeNull();
    await expect(registry.api.runPreset("busy")).rejects.toMatchObject({ code: "unknown_preset" });
  });

  it("gives a registry that keeps nothing", async () => {
    const registry = production.getDevControlsRegistry();
    expect(production.getDevControlsRegistry()).toBe(registry);
    const unregister = registry.register({ id: "a", label: "A", kind: "toggle" }, () => {});
    unregister();
    expect(registry.api.list()).toEqual([]);
    expect(registry.api.log()).toEqual([]);
    const listener = vi.fn();
    registry.api.subscribe(listener)();
    expect(listener).not.toHaveBeenCalled();
    await expect(registry.api.run("a")).rejects.toMatchObject({ code: "unknown_control" });
    expect(() => registry.api.state("a")).toThrow(production.DevControlError);
    const pageApi = {};
    expect(production.installControlsApi(production.createDevControlsRegistry(), pageApi)).toBe(false);
    expect(pageApi).toEqual({});
    expect(PAGE_API_GLOBAL in globalThis).toBe(false);
  });

  it("refuses a state update for a control stripped from production", () => {
    const registry = production.getDevControlsRegistry();
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => {});
    expect(() => registry.setState("offline", true)).toThrow(expect.objectContaining({ code: "unknown_control" }));
  });

  it("never contains the registry's marker, which the development registry carries", () => {
    // The production module's own sources: itself and the modules it imports.
    for (const file of ["production.ts", "definition.ts", "json.ts", "clock.ts", "presets.ts"]) {
      expect(readFileSync(join(PACKAGE_DIR, "src", file), "utf8")).not.toContain(DEV_CONTROLS_REGISTRY_MARKER);
    }
    const source = readFileSync(join(PACKAGE_DIR, "src/production.ts"), "utf8");
    expect([...new Set([...source.matchAll(/from "\.\/([\w.-]+)\.js"/g)].map((match) => match[1]))].sort()).toEqual(["clock", "definition", "json", "presets"]);
    // The only import of the registry module is a type.
    expect(source).toMatch(/typeof import\("\.\/registry\.js"\)/);
    expect(source).not.toMatch(/^import [^\n]*"\.\/registry\.js"/m);
    expect(Object.prototype.toString.call(development.createDevControlsRegistry())).toBe(`[object ${DEV_CONTROLS_REGISTRY_MARKER}]`);
  });
});

describe("the package manifest", () => {
  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8")) as {
    exports: Record<string, Record<string, string>>;
    scripts: Record<string, string>;
  };

  it("selects the production module under the production condition, ahead of import and default", () => {
    const entry = manifest.exports["."]!;
    expect(entry.production).toBe("./dist/production.js");
    const conditions = Object.keys(entry);
    expect(conditions.indexOf("production")).toBeLessThan(conditions.indexOf("import"));
    expect(conditions.indexOf("production")).toBeLessThan(conditions.indexOf("default"));
    expect(manifest.exports["./production"]).toMatchObject({ import: "./dist/production.js", default: "./dist/production.js" });
    expect(manifest.scripts.build).toContain("src/production.ts");
  });
});
