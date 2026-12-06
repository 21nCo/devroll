import { execFile } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import react from "@vitejs/plugin-react";
import { build, BuildEnvironment, type InlineConfig, type Plugin, type PluginOption, type ResolvedConfig } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { iterbar } from "../index.js";
import { fixtureRoot, writeFixture } from "./fixture.test-support.js";
import { runCheck, type CheckResult } from "./index.js";

// Each fixture is a small app in a temporary folder that resolves this package's React, Svelte and their Vite plugins.
// `@iterbar/react` stays external: the analysis reads the app's source, not the package's.

vi.setConfig({ testTimeout: 90_000 });

const execFileAsync = promisify(execFile);

let root: string;

beforeEach(async () => {
  root = await fixtureRoot("iterbar-output-");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function write(files: Record<string, string>): Promise<void> {
  return writeFixture(root, files);
}

const EXTERNAL = { external: [/^@iterbar\//] };
const HEADER = 'import { Variants } from "@iterbar/react";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n';
const ONE = `${HEADER}export const Panel = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`;
const TWO = `${HEADER}export const Panel = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`;
const PLAIN = "export const Panel = () => <p>plain</p>;\n";

/** The usages without their columns and framework, to compare. */
function found(result: CheckResult): { file: string; line: number; variants: readonly string[] | null }[] {
  return result.usages.map(({ file, line, variants }) => ({ file, line, variants }));
}

function check(config: InlineConfig): Promise<CheckResult> {
  return runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", ...config } });
}

/** A client and an SSR build of one app: the client renders `src/Client.tsx`, the server `src/Server.tsx`. */
async function clientAndServer(client: string, server: string): Promise<void> {
  await write({
    "index.html": '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    "src/main.tsx": 'import { createRoot } from "react-dom/client";\nimport { Panel } from "./Client";\ncreateRoot(document.getElementById("root")!).render(<Panel />);\n',
    "src/Client.tsx": client,
    "src/entry-server.tsx": 'import { renderToString } from "react-dom/server";\nimport { Panel } from "./Server";\nexport const render = () => renderToString(<Panel />);\n',
    "src/Server.tsx": server,
  });
}

/** Records when each environment's build starts and ends, to show the check's builds never overlap. */
function timeline(events: string[]): Plugin {
  return {
    name: "timeline",
    buildStart() {
      events.push(`start ${this.environment.name}`);
    },
    closeBundle() {
      events.push(`end ${this.environment.name}`);
    },
  };
}

/** Both environments of {@link clientAndServer}, built by the app's builder (`buildApp`, or Vite's own order). */
function twoEnvironments(plugins: PluginOption[], buildApp?: NonNullable<InlineConfig["builder"]>["buildApp"]): InlineConfig {
  return {
    plugins,
    builder: buildApp ? { buildApp } : {},
    environments: {
      client: { build: { write: false, rollupOptions: { ...EXTERNAL, input: join(root, "index.html") } } },
      ssr: { build: { write: false, ssr: join(root, "src/entry-server.tsx"), rollupOptions: EXTERNAL } },
    },
  };
}

describe("iterbar check over a client and an SSR build", () => {
  it("builds both in turn and reports a leftover only the server renders, once", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), TWO);
    const events: string[] = [];
    const result = await check(twoEnvironments([react(), iterbar(), timeline(events)]));
    expect(events).toEqual(["start client", "end client", "start ssr", "end ssr"]);
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers.map(({ file, variants }) => ({ file, variants }))).toEqual([{ file: "src/Server.tsx", variants: ["a", "b"] }]);
    expect(found(result)).toEqual([
      { file: "src/Client.tsx", line: 4, variants: ["a"] },
      { file: "src/Server.tsx", line: 4, variants: ["a", "b"] },
    ]);
  });

  it("passes the clean equivalent", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), ONE);
    expect(await check(twoEnvironments([react(), iterbar()]))).toMatchObject({ passed: true, error: null });
  });

  it("fails, naming it, a build the Iterbar plugin's applyToEnvironment leaves out when its output uses an Iterbar package", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), TWO);
    const clientOnly = { ...iterbar(), applyToEnvironment: (environment: { name: string }) => environment.name === "client" };
    const result = await check(twoEnvironments([react(), clientOnly]));
    expect(result.passed).toBe(false);
    expect(result.error).toBe("the ssr build has no Iterbar analysis, and its output may use Variants (it imports @iterbar/react); "
      + "add iterbar() from @iterbar/vite to its plugins");
    // The client build's usages stay in the result.
    expect(found(result)).toEqual([{ file: "src/Client.tsx", line: 4, variants: ["a"] }]);
  });

  it("passes a build the Iterbar plugin leaves out when its output shows no Iterbar package", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), PLAIN);
    const clientOnly = { ...iterbar(), applyToEnvironment: (environment: { name: string }) => environment.name === "client" };
    expect(await check(twoEnvironments([react(), clientOnly]))).toMatchObject({ passed: true, error: null });
  });

  it("fails on a server leftover when an SSR options hook removes the check's plugin by name (ROLL-86)", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), TWO);
    const filter: Plugin = {
      name: "filter-check",
      applyToEnvironment: (environment) => environment.name === "ssr",
      options(options) {
        return { ...options, plugins: [options.plugins].flat().filter((plugin) => !(plugin && typeof plugin === "object" && "name" in plugin && plugin.name === "iterbar-check")) };
      },
    };
    const result = await check(twoEnvironments([react(), iterbar(), filter]));
    expect(result.passed).toBe(false);
    expect(result.leftovers.map((usage) => usage.file)).toEqual(["src/Server.tsx"]);
  });

  it("fails, naming the build, when an SSR options hook removes the Iterbar plugin itself", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), TWO);
    const filter: Plugin = {
      name: "filter-iterbar",
      applyToEnvironment: (environment) => environment.name === "ssr",
      options(options) {
        return { ...options, plugins: [options.plugins].flat().filter((plugin) => !(plugin && typeof plugin === "object" && "name" in plugin && String(plugin.name).startsWith("iterbar"))) };
      },
    };
    const result = await check(twoEnvironments([react(), iterbar(), filter]));
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("the ssr build has no Iterbar analysis") });
  });
});

describe("iterbar check of builds an app builder requests together", () => {
  it("runs builds requested with Promise.all one at a time", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), TWO);
    const events: string[] = [];
    const result = await check(twoEnvironments([react(), iterbar(), timeline(events)], async (builder) => {
      await Promise.all([builder.build(builder.environments.client!), builder.build(builder.environments.ssr!)]);
    }));
    expect(events).toEqual(["start client", "end client", "start ssr", "end ssr"]);
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers.map((usage) => usage.file)).toEqual(["src/Server.tsx"]);
  });

  it("keeps the usages of a finished build when the next one fails during output", async () => {
    await clientAndServer(TWO.replace("pricing", "hero"), ONE);
    const failing: Plugin = {
      name: "fail-output",
      applyToEnvironment: (environment) => environment.name === "ssr",
      generateBundle() {
        throw new Error("test output failure");
      },
    };
    const result = await check(twoEnvironments([react(), iterbar(), failing], async (builder) => {
      await Promise.all([builder.build(builder.environments.client!), builder.build(builder.environments.ssr!)]);
    }));
    expect(result.passed).toBe(false);
    expect(result.error).toContain("the ssr build failed");
    expect(result.error).toContain("test output failure");
    // The failed build's analysis had finished, so its usages stay too.
    expect(found(result)).toEqual([
      { file: "src/Client.tsx", line: 4, variants: ["a", "b"] },
      { file: "src/Server.tsx", line: 4, variants: ["a"] },
    ]);
    expect(result.report).toContain("1 Variants usage found so far still has more than one variant:\n  src/Client.tsx:4:28 hero: a, b");
  });

  it("fails when a build a running build's hook requested, and the check refused, never runs", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), TWO);
    const nested: Plugin = {
      name: "unawaited-nested-request",
      applyToEnvironment: (environment) => environment.name === "client",
      closeBundle() {
        void builder!.build(builder!.environments.ssr!).catch(() => undefined);
      },
    };
    let builder: Parameters<NonNullable<NonNullable<InlineConfig["builder"]>["buildApp"]>>[0] | undefined;
    const result = await check(twoEnvironments([react(), iterbar(), nested], async (app) => {
      builder = app;
      await app.build(app.environments.client!);
    }));
    expect(result).toMatchObject({ passed: false, error: "the ssr build was requested while another build of the check ran, and never ran" });
  });

  it("runs another app's check from a hook of a check build", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), ONE);
    await write({ "other/index.html": '<!doctype html><script type="module" src="./main.tsx"></script>', "other/main.tsx": `import { Panel } from "./Panel";\nconsole.log(Panel);\n`, "other/Panel.tsx": TWO });
    let inner: CheckResult | undefined;
    const nested: Plugin = {
      name: "nested-check",
      async closeBundle() {
        inner = await runCheck({ root: join(root, "other"), configFile: false, inlineConfig: { logLevel: "silent", plugins: [react(), iterbar()], build: { write: false, rollupOptions: EXTERNAL } } });
      },
    };
    const outer = await check({ plugins: [react(), iterbar(), nested], build: { write: false, rollupOptions: EXTERNAL } });
    expect(outer).toMatchObject({ passed: true, error: null });
    expect(inner).toMatchObject({ passed: false, error: null });
    expect(inner!.leftovers.map((usage) => usage.file)).toEqual(["Panel.tsx"]);
  });

  it("fails when a late config hook turns watch on for a build whose refusal the app's builder ignores", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), TWO);
    const watch: Plugin = {
      name: "late-watch",
      applyToEnvironment: (environment) => environment.name === "client",
      closeBundle() {
        (builder!.environments.ssr!.config.build as { watch: unknown }).watch = {};
      },
    };
    let builder: Parameters<NonNullable<NonNullable<InlineConfig["builder"]>["buildApp"]>>[0] | undefined;
    const result = await check(twoEnvironments([react(), iterbar(), watch], async (app) => {
      builder = app;
      await app.build(app.environments.client!);
      await app.build(app.environments.ssr!).catch(() => undefined);
    }));
    expect(result).toMatchObject({ passed: false, error: "build.watch is still on for the ssr build; iterbar check builds once" });
  });

  it("still runs a requested build after an earlier one fails, and keeps its usages", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), TWO);
    const failing: Plugin = {
      name: "fail-client",
      applyToEnvironment: (environment) => environment.name === "client",
      generateBundle() {
        throw new Error("test client failure");
      },
    };
    const result = await check(twoEnvironments([react(), iterbar(), failing], async (builder) => {
      await Promise.all([builder.build(builder.environments.client!), builder.build(builder.environments.ssr!)]);
    }));
    expect(result.error).toContain("the client build failed");
    expect(result.leftovers.map((usage) => usage.file)).toEqual(["src/Server.tsx"]);
  });

  it("finishes a build the app builder requests without waiting for it before returning", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), TWO);
    const result = await check(twoEnvironments([react(), iterbar()], async (builder) => {
      await builder.build(builder.environments.client!);
      void builder.build(builder.environments.ssr!);
    }));
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers.map((usage) => usage.file)).toEqual(["src/Server.tsx"]);
  });

  it.each(["buildStart", "closeBundle"] as const)("fails on a build a plugin starts without waiting for it, still in its %s hook as the checked build returns", async (hook) => {
    await clientAndServer(ONE, ONE);
    await write({ "child/index.html": '<!doctype html><script type="module" src="./main.tsx"></script>', "child/main.tsx": `import { Panel } from "../src/Client";\nconsole.log(Panel);\n` });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const childReached = new Promise<void>((resolve) => { reached = resolve; });
    let child: Promise<unknown> | undefined;
    const detached: Plugin = {
      name: "detached-build",
      async closeBundle() {
        // Held after its analysis and output when it holds in closeBundle.
        const hold: Plugin = { name: "hold", [hook]: async () => { reached(); await released; } };
        child = build({ root: join(root, "child"), configFile: false, logLevel: "silent", plugins: [react(), iterbar(), hold], build: { write: false, rollupOptions: EXTERNAL } });
        await childReached;
      },
    };
    const result = await check({ plugins: [react(), iterbar(), detached], build: { write: false, rollupOptions: EXTERNAL } });
    release();
    await child;
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("that the client build started did not finish before it") });
  });

  it("keeps the usages of a build a failing build started and waited for", async () => {
    await clientAndServer(ONE, ONE);
    await write({ "child/index.html": '<!doctype html><script type="module" src="./main.tsx"></script>', "child/main.tsx": `import { Panel } from "./Panel";\nconsole.log(Panel);\n`, "child/Panel.tsx": TWO });
    const parent: Plugin = {
      name: "build-then-fail",
      async closeBundle() {
        await build({ root: join(root, "child"), configFile: false, logLevel: "silent", plugins: [react(), iterbar()], build: { write: false, rollupOptions: EXTERNAL } });
        throw new Error("test failure after the child build");
      },
    };
    const result = await check({ plugins: [react(), iterbar(), parent], build: { write: false, rollupOptions: EXTERNAL } });
    expect(result.error).toContain("test failure after the child build");
    expect(result.leftovers.map(({ file, variants }) => ({ file, variants }))).toEqual([{ file: "Panel.tsx", variants: ["a", "b"] }]);
  });

  it("keeps the usages a started build's analysis finished when that build then fails", async () => {
    await clientAndServer(ONE, ONE);
    await write({ "child/index.html": '<!doctype html><script type="module" src="./main.tsx"></script>', "child/main.tsx": `import { Panel } from "./Panel";\nconsole.log(Panel);\n`, "child/Panel.tsx": TWO });
    const failing: Plugin = { name: "fail-child-output", generateBundle() { throw new Error("test child output failure"); } };
    const parent: Plugin = {
      name: "build-failing-child",
      async closeBundle() {
        await build({ root: join(root, "child"), configFile: false, logLevel: "silent", plugins: [react(), iterbar(), failing], build: { write: false, rollupOptions: EXTERNAL } }).catch(() => {});
      },
    };
    const result = await check({ plugins: [react(), iterbar(), parent], build: { write: false, rollupOptions: EXTERNAL } });
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("that the client build started did not finish before it") });
    expect(result.leftovers.map(({ file, variants }) => ({ file, variants }))).toEqual([{ file: "Panel.tsx", variants: ["a", "b"] }]);
  });

  it("keeps the usages of a worker a started build bundled when that build then fails", async () => {
    await clientAndServer(ONE, ONE);
    await write({
      "child/index.html": '<!doctype html><script type="module" src="./main.ts"></script>',
      "child/main.ts": 'new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });\n',
      "child/worker.ts": 'import { Panel } from "./Panel";\nself.postMessage(String(Panel));\n',
      "child/Panel.tsx": TWO,
    });
    const failing: Plugin = { name: "fail-child-output", generateBundle() { throw new Error("test child output failure"); } };
    const parent: Plugin = {
      name: "build-failing-child",
      async closeBundle() {
        await build({
          root: join(root, "child"), configFile: false, logLevel: "silent", plugins: [react(), iterbar(), failing],
          worker: { format: "es", rollupOptions: EXTERNAL, plugins: () => [react(), iterbar()] },
          build: { write: false, rollupOptions: EXTERNAL },
        }).catch(() => {});
      },
    };
    const result = await check({ plugins: [react(), iterbar(), parent], build: { write: false, rollupOptions: EXTERNAL } });
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("that the client build started did not finish before it") });
    expect(result.leftovers.map(({ file, variants }) => ({ file, variants }))).toEqual([{ file: "Panel.tsx", variants: ["a", "b"] }]);
  });

  it("reports only the build error when a build fails before Babel compiled a module that imports Iterbar", async () => {
    await clientAndServer(TWO, ONE);
    const failing: Plugin = { name: "fail-transform", transform(_code, id) { if (id.endsWith("/src/Client.tsx")) throw new Error("test transform failure"); } };
    const result = await check({ plugins: [iterbar(), failing, react()], build: { write: false, rollupOptions: EXTERNAL } });
    expect(result.error).toContain("test transform failure");
    expect(result.usages).toEqual([]);
  });

  it("refuses, by name, a build that a hook of a running build requests, instead of waiting forever", async () => {
    await clientAndServer(ONE.replace("pricing", "hero"), ONE);
    let refusal: unknown;
    const nested: Plugin = {
      name: "nested-request",
      applyToEnvironment: (environment) => environment.name === "client",
      async closeBundle() {
        await builder!.build(builder!.environments.ssr!).catch((error: unknown) => { refusal = error; });
      },
    };
    let builder: Parameters<NonNullable<NonNullable<InlineConfig["builder"]>["buildApp"]>>[0] | undefined;
    const result = await check(twoEnvironments([react(), iterbar(), nested], async (app) => {
      builder = app;
      await app.build(app.environments.client!);
      await app.build(app.environments.ssr!);
    }));
    expect(String(refusal)).toContain("the ssr build was requested while another build of the check ran");
    expect(result).toMatchObject({ passed: true, error: null });
  });

});

/** An app whose client bundles `src/worker.ts`, which imports `src/Panel.tsx`; the page imports `src/Page.tsx`. */
async function workerApp(panel: string, page = PLAIN.replace("Panel", "Page")): Promise<void> {
  await write({
    "index.html": '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    "src/main.tsx": 'import { createRoot } from "react-dom/client";\nimport { Page } from "./Page";\n'
      + 'new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });\ncreateRoot(document.getElementById("root")!).render(<Page />);\n',
    "src/Page.tsx": page,
    "src/worker.ts": 'import { Panel } from "./Panel";\nself.postMessage(String(Panel));\n',
    "src/Panel.tsx": panel,
  });
}

/** A client build whose environment is made by a custom `createEnvironment` from a shallow copy of the resolved config. */
function copiedEnvironment(plugins: PluginOption[], worker: InlineConfig["worker"] = {}): InlineConfig {
  return {
    plugins,
    worker: { format: "es", rollupOptions: EXTERNAL, ...worker },
    build: { write: false, rollupOptions: EXTERNAL },
    environments: {
      client: { build: { createEnvironment: (name, config) => new BuildEnvironment(name, { ...config } as ResolvedConfig) } },
    },
  };
}

describe("iterbar check of bundled workers", () => {
  it("fails, naming the worker, when a worker no analysis reads uses an Iterbar package", async () => {
    await workerApp(TWO);
    const result = await check(copiedEnvironment([react(), iterbar()]));
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/^the worker assets\/worker-[\w-]+\.js of the client build has no Iterbar analysis, and its output may use Variants \(it imports @iterbar\/react\)/);
  });

  it("reports the leftover of a worker the Iterbar plugin analyses, attributed to the build that bundles it", async () => {
    await workerApp(TWO);
    const result = await check(copiedEnvironment([react(), iterbar()], { plugins: () => [react(), iterbar()] }));
    expect(result).toMatchObject({ passed: false, error: null });
    expect(found(result)).toEqual([{ file: "src/Panel.tsx", line: 4, variants: ["a", "b"] }]);
  });

  it("passes a clean worker, analysed or not", async () => {
    await workerApp(PLAIN);
    expect(await check(copiedEnvironment([react(), iterbar()]))).toMatchObject({ passed: true, error: null });
    expect(await check(copiedEnvironment([react(), iterbar()], { plugins: () => [react(), iterbar()] }))).toMatchObject({ passed: true, error: null });
  });

  it("reads a worker whose component the page loads first", async () => {
    await workerApp(TWO, 'import { Panel } from "./Panel";\nexport const Page = () => <Panel />;\n');
    const result = await check(copiedEnvironment([react(), iterbar()], { plugins: () => [react(), iterbar()] }));
    expect(result).toMatchObject({ passed: false, error: null });
    // One usage, from the page's graph and the worker's alike.
    expect(found(result)).toEqual([{ file: "src/Panel.tsx", line: 4, variants: ["a", "b"] }]);
  });

  it.each(["worker", "my worker"])("fails on a worker whose options a buildStart hook replaces, so the check cannot see it (ROLL-81): %s.ts", async (name) => {
    await workerApp(TWO);
    if (name !== "worker") {
      await rm(join(root, "src/worker.ts"));
      await write({
        [`src/${name}.ts`]: 'import { Panel } from "./Panel";\nself.postMessage(String(Panel));\n',
        "src/main.tsx": 'import { createRoot } from "react-dom/client";\nimport { Page } from "./Page";\n'
          + `new Worker(new URL("./${name}.ts", import.meta.url), { type: "module" });\ncreateRoot(document.getElementById("root")!).render(<Page />);\n`,
      });
    }
    let resolved: { worker: ResolvedConfig["worker"] } | undefined;
    const replace: Plugin = {
      name: "replace-worker",
      configResolved(config) {
        resolved = config as { worker: ResolvedConfig["worker"] };
      },
      buildStart() {
        // The options Vite bundles workers with, replaced late by a factory of the plugin's own, which leaves out what
        // it did not expect: the check's worker probe.
        const saved = resolved!.worker;
        const own = (plugins: readonly Plugin[]) => plugins.filter((plugin) => plugin.name !== "iterbar-check-worker");
        resolved!.worker = {
          ...saved,
          plugins: async (chain) => {
            const config = await saved.plugins(chain);
            const client = config.environments.client!;
            return { ...config, plugins: own(config.plugins), environments: { ...config.environments, client: { ...client, plugins: own(client.plugins) } } };
          },
        };
      },
    };
    const result = await check({ plugins: [react(), iterbar(), replace], worker: { format: "es", rollupOptions: EXTERNAL }, build: { write: false, rollupOptions: EXTERNAL } });
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(new RegExp(`^the client build bundles the worker assets/${name}-[\\w-]+\\.js, whose output iterbar check cannot read$`));
  });

  it("leaves a worker of a separate build that a closeBundle hook starts with the app's worker options to that build (ROLL-82)", async () => {
    await workerApp(TWO);
    await write({
      "other/index.html": '<!doctype html><script type="module" src="./main.ts"></script>',
      "other/main.ts": 'new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });\n',
      // The checked app no longer bundles the worker; only the separate build does.
      "src/main.tsx": 'import { createRoot } from "react-dom/client";\nimport { Page } from "./Page";\ncreateRoot(document.getElementById("root")!).render(<Page />);\n',
    });
    const workerOptions: InlineConfig["worker"] = { format: "es", rollupOptions: EXTERNAL };
    let separate: { output: readonly { fileName: string }[] } | undefined;
    const copy: Plugin = {
      name: "separate-build",
      async closeBundle() {
        separate = await build({
          root: join(root, "other"), configFile: false, logLevel: "silent", plugins: [react()],
          worker: workerOptions, build: { write: false, rollupOptions: EXTERNAL },
        }) as unknown as { output: readonly { fileName: string }[] };
      },
    };
    const result = await check({ plugins: [react(), iterbar(), copy], worker: workerOptions, build: { write: false, rollupOptions: EXTERNAL } });
    expect(result).toMatchObject({ passed: true, error: null });
    expect(separate?.output.some((file) => /worker-[\w-]+\.js$/.test(file.fileName))).toBe(true);
    // The check adds its worker probe through Vite's config merge, never to the app's own options (ROLL-79).
    expect(workerOptions).toEqual({ format: "es", rollupOptions: EXTERNAL });
  });
});

describe("iterbar check of other emitted scripts and split workers", () => {
  it("passes a script the app imports as a URL, which Vite copies as it is", async () => {
    await write({
      "index.html": '<!doctype html><script type="module" src="/src/main.ts"></script>',
      "src/main.ts": 'import helper from "./helper.mjs?url";\nconsole.log(helper);\n',
      "src/helper.mjs": "export const helper = 1;\n",
    });
    expect(await check({ plugins: [react(), iterbar()], build: { write: false, assetsInlineLimit: 0, rollupOptions: EXTERNAL } })).toMatchObject({ passed: true, error: null });
  });

  it("passes a script a plugin emits that only the page loads, such as a service worker registration", async () => {
    await write({
      "index.html": '<!doctype html><script type="module" src="/src/main.ts"></script>',
      "src/main.ts": "console.log(1);\n",
    });
    const register: Plugin = {
      name: "register-service-worker",
      generateBundle() { this.emitFile({ type: "asset", fileName: "registerSW.js", source: "navigator.serviceWorker.register('/sw.js');\n" }); },
      transformIndexHtml: () => [{ tag: "script", attrs: { src: "/registerSW.js" }, injectTo: "head" }],
    };
    expect(await check({ plugins: [react(), iterbar(), register], build: { write: false, rollupOptions: EXTERNAL } })).toMatchObject({ passed: true, error: null });
  });

  it("matches every file of a worker that splits into chunks", async () => {
    await workerApp(PLAIN);
    await write({ "src/worker.ts": 'const { Panel } = await import("./Panel");\nself.postMessage(String(Panel));\n' });
    expect(await check(copiedEnvironment([react(), iterbar()]))).toMatchObject({ passed: true, error: null });
    await write({ "src/Panel.tsx": TWO });
    const read = await check(copiedEnvironment([react(), iterbar()], { plugins: () => [react(), iterbar()] }));
    expect(read).toMatchObject({ passed: false, error: null });
    expect(found(read)).toEqual([{ file: "src/Panel.tsx", line: 4, variants: ["a", "b"] }]);
  });

  it("keeps the usages of an analysed worker when the build that bundles it fails during output", async () => {
    await workerApp(TWO);
    const failing: Plugin = { name: "fail-output", generateBundle() { throw new Error("test output failure"); } };
    const result = await check(copiedEnvironment([react(), iterbar(), failing], { plugins: () => [react(), iterbar()] }));
    expect(result.error).toContain("test output failure");
    expect(found(result)).toEqual([{ file: "src/Panel.tsx", line: 4, variants: ["a", "b"] }]);
  });

  it("matches a worker's files whatever their extension", async () => {
    await workerApp(TWO);
    const result = await check(copiedEnvironment([react(), iterbar()], {
      plugins: () => [react(), iterbar()],
      rollupOptions: { ...EXTERNAL, output: { entryFileNames: "workers/[name]-[hash].JS" } },
    }));
    expect(result).toMatchObject({ passed: false, error: null });
    expect(found(result)).toEqual([{ file: "src/Panel.tsx", line: 4, variants: ["a", "b"] }]);
  });

  it("matches a worker that a second environment of a shared config reuses without bundling it again", async () => {
    await workerApp(PLAIN);
    const input = join(root, "index.html");
    const result = await check({
      plugins: [react(), iterbar()],
      worker: { format: "es", rollupOptions: EXTERNAL },
      builder: { sharedConfigBuild: true, sharedPlugins: true },
      environments: {
        client: { build: { write: false, rollupOptions: { ...EXTERNAL, input } } },
        second: { consumer: "client", build: { write: false, outDir: "dist-second", rollupOptions: { ...EXTERNAL, input } } },
      },
    });
    expect(result).toMatchObject({ passed: true, error: null });
  });

  it("matches the clean worker of a build a plugin starts with its own config", async () => {
    await workerApp(PLAIN);
    await write({ "child/index.html": '<!doctype html><script type="module" src="./main.ts"></script>', "child/main.ts": 'new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });\n' });
    const secondary: Plugin = {
      name: "secondary-build",
      async closeBundle() {
        await build({ root: join(root, "child"), configFile: false, logLevel: "silent", plugins: [react(), iterbar()], worker: { format: "es", rollupOptions: EXTERNAL }, build: { write: false, rollupOptions: EXTERNAL } });
      },
    };
    expect(await check(copiedEnvironment([react(), iterbar(), secondary]))).toMatchObject({ passed: true, error: null });
  });
});

describe("iterbar check of an inline worker", () => {
  it("matches a worker Vite inlines to its entry module", async () => {
    await write({
      "index.html": '<!doctype html><script type="module" src="/src/main.ts"></script>',
      "src/main.ts": 'import Work from "./worker.ts?worker&inline";\nnew Work();\n',
      "src/worker.ts": 'import { Panel } from "./Panel";\nself.postMessage(String(Panel));\n',
      "src/Panel.tsx": TWO,
    });
    const unread = await check(copiedEnvironment([react(), iterbar()]));
    expect(unread.error).toMatch(/^the worker src\/worker\.ts of the client build has no Iterbar analysis/);
    const read = await check(copiedEnvironment([react(), iterbar()], { plugins: () => [react(), iterbar()] }));
    expect(read).toMatchObject({ passed: false, error: null });
    expect(found(read)).toEqual([{ file: "src/Panel.tsx", line: 4, variants: ["a", "b"] }]);
  });
});

describe("iterbar check of a plain Vite app with a plugin named as SvelteKit's", () => {
  it("passes a clean app whose plugin is named vite-plugin-sveltekit-compile (ROLL-87)", async () => {
    await write({
      "index.html": '<!doctype html><script type="module" src="/src/main.tsx"></script>',
      "src/main.tsx": 'import { Panel } from "./Panel";\nconsole.log(Panel);\n',
      "src/Panel.tsx": ONE,
    });
    const namesake: Plugin = { name: "vite-plugin-sveltekit-compile", writeBundle() {} };
    expect(await check({ plugins: [react(), iterbar(), namesake], build: { rollupOptions: EXTERNAL } })).toMatchObject({ passed: true, error: null });
    expect((await readdir(join(root, "dist"))).length).toBeGreaterThan(0);
  });
});

// Stock SvelteKit: its server build starts its client build in `writeBundle`, from the app's own Vite config file.

/** A stand-in `@iterbar/svelte`, whose Variants renders the default, installed in `vendor/node_modules`: an alias reaches it. */
const KIT_ITERBAR = join("vendor", "node_modules", "@iterbar", "svelte");

async function standInIterbarSvelte(): Promise<void> {
  await write({
    [join(KIT_ITERBAR, "package.json")]: JSON.stringify({
      name: "@iterbar/svelte", version: "0.0.0-test", type: "module", svelte: "./index.js", exports: { ".": { svelte: "./index.js", default: "./index.js" } },
    }),
    [join(KIT_ITERBAR, "index.js")]: 'export { default as Variants } from "./Variants.svelte";\n',
    [join(KIT_ITERBAR, "Variants.svelte")]: "<script>\n  let { variants, default: chosen } = $props();\n  const Chosen = $derived(variants[chosen]);\n</script>\n\n<Chosen />\n",
  });
}

const KIT_VARIANTS = '<script>\n  import { Variants } from "@iterbar/svelte";\n  import A from "$lib/A.svelte";\n  import B from "$lib/B.svelte";\n</script>\n\n';
const KIT_ONE = `${KIT_VARIANTS}<Variants slot="pricing" default="a" variants={{ a: A }} />\n`;
const KIT_TWO = `${KIT_VARIANTS}<Variants slot="pricing" default="a" variants={{ a: A, b: B }} />\n`;

/**
 * A SvelteKit app: its page renders `page`, and its client hooks (in the client graph only) load `src/lib/Client.svelte`
 * with `client`. `files` adds or replaces files.
 */
async function kitApp(page: string, client: string, files: Record<string, string> = {}, config = ""): Promise<void> {
  await standInIterbarSvelte();
  const plugin = join(import.meta.dirname, "..", "..", "dist", "index.js");
  await write({
    "package.json": JSON.stringify({ name: "kit-app", private: true, type: "module" }),
    "svelte.config.js": "export default { kit: {} };\n",
    "vite.config.js": `import { sveltekit } from "@sveltejs/kit/vite";\nimport { iterbar } from ${JSON.stringify(plugin)};\n`
      + `export default { logLevel: "silent", plugins: [sveltekit(), iterbar()], `
      + `resolve: { alias: { "@iterbar/svelte": ${JSON.stringify(join(root, KIT_ITERBAR, "index.js"))} } }${config} };\n`,
    "src/app.html": "<!doctype html>\n<html>\n<head>%sveltekit.head%</head>\n<body><div>%sveltekit.body%</div></body>\n</html>\n",
    // Every SvelteKit app has a static folder; its server-only build copies it as its client output.
    "static/robots.txt": "User-agent: *\n",
    "src/lib/A.svelte": "<p>A</p>\n",
    "src/lib/B.svelte": "<p>B</p>\n",
    "src/routes/+page.svelte": page,
    "src/hooks.client.js": 'import Client from "$lib/Client.svelte";\nexport const init = () => console.log(Client);\n',
    "src/lib/Client.svelte": client,
    ...files,
  });
}

/**
 * `iterbar check` of the built package, run in its own process in the app's folder, as the CLI runs it: SvelteKit
 * reads its config and routes from the working folder, and keeps state between builds in its module.
 */
async function kitCheck(): Promise<CheckResult> {
  const check = pathToFileURL(join(import.meta.dirname, "..", "..", "dist", "check", "index.js")).href;
  const script = `const { runCheck } = await import(${JSON.stringify(check)});\n`
    + `const { writeFileSync } = await import("node:fs");\n`
    + `writeFileSync("check.json", JSON.stringify(await runCheck({ root: process.cwd(), configFile: "vite.config.js" })));\n`;
  // A script file, not `--eval`: SvelteKit's workers inherit the process's flags.
  await write({ "check.mjs": script });
  // The result goes to a file: SvelteKit prints to standard output.
  await execFileAsync(process.execPath, ["check.mjs"], { cwd: root, timeout: 80_000, maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(await readFile(join(root, "check.json"), "utf8")) as CheckResult;
}

describe("iterbar check of stock SvelteKit", () => {
  it("reports a leftover only the client build renders, and passes once it is collapsed (ROLL-74)", async () => {
    await kitApp(KIT_ONE, KIT_TWO.replace("pricing", "client"));
    const leftover = await kitCheck();
    expect(leftover).toMatchObject({ passed: false, error: null });
    expect(leftover.leftovers.map(({ file, slot, variants }) => ({ file, slot, variants }))).toEqual([
      { file: "src/lib/Client.svelte", slot: "client", variants: ["a", "b"] },
    ]);
    await write({ "src/lib/Client.svelte": KIT_ONE.replace("pricing", "client") });
    expect(await kitCheck()).toMatchObject({ passed: true, error: null });
  });

  it("checks a server-only app (CSR off) from its server output: clean passes, a server leftover fails", async () => {
    await kitApp(KIT_ONE, KIT_ONE.replace("pricing", "client"), { "src/routes/+layout.js": "export const csr = false;\n" });
    expect(await kitCheck()).toMatchObject({ passed: true, error: null });
    await write({ "src/routes/+page.svelte": KIT_TWO });
    const leftover = await kitCheck();
    expect(leftover).toMatchObject({ passed: false, error: null });
    expect(leftover.leftovers.map((usage) => usage.file)).toEqual(["src/routes/+page.svelte"]);
  });

  it("does not demand the client build that generate-only mode never starts, with a service worker configured", async () => {
    await kitApp(KIT_ONE, KIT_TWO.replace("pricing", "client"), { "src/service-worker.js": "self.addEventListener(\"fetch\", () => {});\n" }, ", build: { write: false }");
    expect(await kitCheck()).toMatchObject({ passed: true, error: null });
  });

  it("follows the routes the build snapshotted when a plugin changes CSR during the build, whatever the files say later", async () => {
    /** A Vite config whose plugin rewrites the layout's CSR setting to `later` once the server build has started. */
    const flipping = async (later: boolean) => {
      const config = await readFile(join(root, "vite.config.js"), "utf8");
      const flip = 'import { writeFileSync } from "node:fs";\n'
        + `const flip = { name: "flip-csr", buildStart() { writeFileSync(new URL("./src/routes/+layout.js", import.meta.url), "export const csr = ${later};\\n"); } };\n`;
      await write({ "vite.config.js": flip + config.replace("plugins: [", "plugins: [flip, ") });
    };
    // On when the build starts: the client build runs and its leftover fails the check, though the files then say off.
    await kitApp(KIT_ONE, KIT_TWO.replace("pricing", "client"), { "src/routes/+layout.js": "export const csr = true;\n" });
    await flipping(false);
    const on = await kitCheck();
    expect(on).toMatchObject({ passed: false, error: null });
    expect(on.leftovers.map((usage) => usage.file)).toEqual(["src/lib/Client.svelte"]);
    // Off when the build starts: no client build runs, so its leftover is not in any output, though the files then say on.
    await kitApp(KIT_ONE, KIT_TWO.replace("pricing", "client"), { "src/routes/+layout.js": "export const csr = false;\n" });
    await flipping(true);
    expect(await kitCheck()).toMatchObject({ passed: true, error: null });
  });

});
