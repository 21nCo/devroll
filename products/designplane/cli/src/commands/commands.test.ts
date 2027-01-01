import { chmod, lstat, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { delimiter, join } from "node:path";
import { openFileUrl } from "@designplane/core/node";
import { ProcessSupervisor } from "@devfn/processes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanUp, startTestDaemon, temporaryDirectory, temporaryProject } from "../test-support.js";
import { runAgents } from "./agents.js";
import { runCheck } from "./check.js";
import { answers, DEV_MARKER, detectDevCommand, findDaemon, runDev } from "./dev.js";
import { addPluginToViteConfig, CLIENT_IMPORT, MCP_ENTRY, planInit, runInit } from "./init.js";
import { runNew, TEMPLATE_ITERBAR_VERSION } from "./new.js";
import { UsageError } from "./shared.js";

afterEach(cleanUp);

const exists = (path: string) => stat(path).then(() => true, () => false);

const SVELTE_CONFIG = `import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [svelte()],
});
`;
const SVELTEKIT_CONFIG = `import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sveltekit(),
  ],
});
`;
const REACT_CONFIG = `import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [react()] });
`;

const FIXTURES = {
  svelte: { "package.json": JSON.stringify({ name: "plain", devDependencies: { svelte: "^5.0.0", vite: "^7.0.0" } }), "vite.config.ts": SVELTE_CONFIG },
  sveltekit: {
    "package.json": JSON.stringify({ name: "kit", devDependencies: { "@sveltejs/kit": "^2.0.0", svelte: "^5.0.0", vite: "^7.0.0" } }),
    "vite.config.ts": SVELTEKIT_CONFIG,
    ".gitignore": "node_modules\n.svelte-kit",
  },
  react: { "package.json": JSON.stringify({ name: "spa", dependencies: { react: "^19.0.0" }, devDependencies: { vite: "^7.0.0" } }), "vite.config.js": REACT_CONFIG },
};

describe("opening the canvas", () => {
  it("gives the browser's opener and the terminal a file, never the key or a code", async () => {
    const { daemon, projectRoot } = await startTestDaemon();
    const bin = await temporaryDirectory("bin");
    const args = join(bin, "arguments");
    for (const name of ["open", "xdg-open"]) await writeFile(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$@" > '${args}.new' && mv '${args}.new' '${args}'\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
    try {
      const report = vi.fn();
      expect(await runDev({ projectRoot, server: false, open: true, report })).toBe(0);
      await expect.poll(() => readFile(args, "utf8").catch(() => "")).toBe(`${openFileUrl(projectRoot)}\n`);
      const said = JSON.stringify(report.mock.calls);
      expect(said).toContain(openFileUrl(projectRoot));
      expect(said).not.toContain(daemon.info.token);
      expect(said).not.toContain("#open=");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it("passes the projects registry location to the dev server it starts", async () => {
  const { projectRoot } = await startTestDaemon();
  await writeFile(join(projectRoot, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
  const projects = join(projectRoot, "home/projects.json");
  vi.stubEnv("DESIGNPLANE_PROJECTS_FILE", projects);
  const controller = new AbortController();
  const start = vi.spyOn(ProcessSupervisor.prototype, "start").mockImplementation(async () => {
    controller.abort();
    throw new Error("test stopped the dev launch");
  });
  try {
    await expect(runDev({ projectRoot, report: () => {}, signal: controller.signal })).rejects.toThrow("test stopped the dev launch");
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ spec: expect.objectContaining({
      env: expect.objectContaining({ DESIGNPLANE_PROJECTS_FILE: projects }),
    }) }));
  } finally {
    start.mockRestore();
    vi.unstubAllEnvs();
  }
});

describe("adding the plugin to a Vite config", () => {
  it("adds the import and the plugin to one-line and multi-line arrays", () => {
    expect(addPluginToViteConfig(SVELTE_CONFIG)).toBe(SVELTE_CONFIG
      .replace("plugins: [svelte()]", "plugins: [svelte(), designplane()]")
      .replace("import { defineConfig } from \"vite\";", "import { defineConfig } from \"vite\";\nimport { designplane } from \"@designplane/vite\";"));
    expect(addPluginToViteConfig(SVELTEKIT_CONFIG)).toContain("    sveltekit(),\n    designplane(),\n  ],");
    expect(addPluginToViteConfig("export default { plugins: [] };")).toBe("import { designplane } from \"@designplane/vite\";\nexport default { plugins: [designplane()] };");
  });

  it("gives up on a shape it does not know", () => {
    expect(addPluginToViteConfig("const plugins = makePlugins();\nexport default { plugins };")).toBeNull();
    expect(addPluginToViteConfig("export default [{ plugins: [a()] }, { plugins: [b()] }];")).toBeNull();
  });
});

describe("designplane init", () => {
  it("plans a plain Vite Svelte project without changing it", async () => {
    const root = await temporaryProject(FIXTURES.svelte);
    const result = await runInit({ projectRoot: root, dryRun: true, skillSource: join(root, "no-skill") });
    expect(result.exitCode).toBe(0);
    expect(result.data).toMatchObject({ framework: "svelte", dryRun: true });
    const steps = (result.data as { steps: { kind: string; path: string | null }[] }).steps;
    expect(steps.map((step) => `${step.kind} ${step.path}`)).toEqual([
      "manual package.json", "write vite.config.ts", "write src/design/landing/hero.frame.svelte", "write .gitignore", "write .mcp.json", "manual null",
    ]);
    expect(result.lines.join("\n")).toContain("Nothing was changed");
    expect(result.lines.join("\n")).toContain("codex mcp add designplane");
    expect(await readFile(join(root, "vite.config.ts"), "utf8")).toBe(SVELTE_CONFIG);
    for (const path of ["src", ".gitignore", ".mcp.json", ".claude"]) expect(await exists(join(root, path)), path).toBe(false);
  });

  it("plans the client hook for SvelteKit and keeps what .gitignore has", async () => {
    const root = await temporaryProject({ ...FIXTURES.sveltekit, "src/hooks.client.ts": "export const handleError = () => undefined;\n" });
    const { framework, steps } = await planInit({ projectRoot: root, skillSource: join(root, "no-skill") });
    expect(framework).toBe("sveltekit");
    const byPath = new Map(steps.map((step) => [step.path, step]));
    expect(byPath.get("src/hooks.client.ts")).toMatchObject({ kind: "write", content: `${CLIENT_IMPORT}\nexport const handleError = () => undefined;\n` });
    expect(byPath.get(".gitignore")).toMatchObject({ kind: "write", content: "node_modules\n.svelte-kit\n.designplane/\n" });
    expect(byPath.get("vite.config.ts")?.content).toContain("designplane(),");
  });

  it("plans a Vite React project with a tsx sample frame", async () => {
    const root = await temporaryProject(FIXTURES.react);
    const result = await runInit({ projectRoot: root, dryRun: true, skillSource: join(root, "no-skill") });
    expect(result.data).toMatchObject({ framework: "react" });
    expect(result.lines.join("\n")).toContain("[would write] src/design/landing/hero.frame.tsx");
    expect(result.lines.join("\n")).toContain("[would write] vite.config.js");
    expect(await readFile(join(root, "vite.config.js"), "utf8")).toBe(REACT_CONFIG);
  });

  it("applies the plan, installs the skill, and has nothing left to write the second time", async () => {
    const root = await temporaryProject({ ...FIXTURES.svelte, ".mcp.json": JSON.stringify({ mcpServers: { other: { command: "other" } } }) });
    const skillSource = await temporaryDirectory("skill");
    await writeFile(join(skillSource, "SKILL.md"), "---\nname: designplane\n---\n");
    await runInit({ projectRoot: root, skillSource });

    expect(await readFile(join(root, "vite.config.ts"), "utf8")).toContain("plugins: [svelte(), designplane()]");
    expect(await exists(join(root, "src/design/landing/hero.frame.svelte"))).toBe(true);
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe(".designplane/\n");
    expect(JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"))).toEqual({ mcpServers: { other: { command: "other" }, designplane: MCP_ENTRY } });
    expect(await exists(join(root, ".claude/skills/designplane/SKILL.md"))).toBe(true);

    const again = await planInit({ projectRoot: root, skillSource });
    expect(again.steps.filter((step) => step.kind === "write")).toEqual([]);
  });

  it("asks for a manual edit when the config or .mcp.json cannot be edited safely", async () => {
    const root = await temporaryProject({ ...FIXTURES.react, "vite.config.js": "export default makeConfig();\n", ".mcp.json": "{ not json" });
    const { steps } = await planInit({ projectRoot: root, skillSource: join(root, "no-skill") });
    expect(steps.find((step) => step.path === "vite.config.js")).toMatchObject({ kind: "manual" });
    expect(steps.find((step) => step.path === ".mcp.json")).toMatchObject({ kind: "manual" });
  });

  it("leaves a plugins array with comments to be edited by hand", () => {
    expect(addPluginToViteConfig("export default {\n  plugins: [\n    react() // fast refresh\n  ],\n};\n")).toBeNull();
    expect(addPluginToViteConfig("export default { plugins, build: { rollupOptions: { plugins: [a()] } } };\n")).toBeNull();
  });

  it("does not write through a link to a file that other projects may share", async () => {
    const shared = join(await temporaryDirectory("shared"), "mcp.json");
    await writeFile(shared, "{}\n");
    const root = await temporaryProject(FIXTURES.react);
    await symlink(shared, join(root, ".mcp.json"));
    const { steps } = await planInit({ projectRoot: root, skillSource: join(root, "no-skill") });
    expect(steps.find((step) => step.path === ".mcp.json")).toMatchObject({ kind: "manual" });
  });

  it("leaves a linked Vite config or .gitignore linked and unchanged", async () => {
    const shared = await temporaryDirectory("shared");
    const root = await temporaryProject(FIXTURES.svelte);
    await writeFile(join(shared, "vite.config.ts"), SVELTE_CONFIG);
    await writeFile(join(shared, "gitignore"), "dist\n");
    await rm(join(root, "vite.config.ts"), { force: true });
    await symlink(join(shared, "vite.config.ts"), join(root, "vite.config.ts"));
    await symlink(join(shared, "gitignore"), join(root, ".gitignore"));
    const { data } = await runInit({ projectRoot: root, skillSource: join(root, "no-skill") });
    const { steps } = data as { steps: { kind: string; path: string | null; summary: string }[] };
    for (const path of ["vite.config.ts", ".gitignore"]) {
      expect(steps.find((step) => step.path === path), path).toMatchObject({ kind: "manual" });
      expect((await lstat(join(root, path))).isSymbolicLink(), path).toBe(true);
    }
    expect(await readFile(join(shared, "vite.config.ts"), "utf8")).toBe(SVELTE_CONFIG);
    expect(await readFile(join(shared, "gitignore"), "utf8")).toBe("dist\n");
  });

  it("leaves a file in a linked folder to the user", async () => {
    const shared = await temporaryDirectory("shared");
    const root = await temporaryProject(FIXTURES.sveltekit);
    await writeFile(join(shared, "hooks.client.ts"), "export {};\n");
    await rm(join(root, "src"), { recursive: true, force: true });
    await symlink(shared, join(root, "src"));
    const { steps } = await planInit({ projectRoot: root, skillSource: join(root, "no-skill") });
    expect(steps.find((step) => step.path?.startsWith("src/hooks.client"))).toMatchObject({ kind: "manual" });
  });

  it.skipIf(process.platform === "win32")("keeps the mode of a file others may write", async () => {
    const root = await temporaryProject({ ...FIXTURES.react, ".mcp.json": "{}\n" });
    await chmod(join(root, ".mcp.json"), 0o664);
    await runInit({ projectRoot: root, skillSource: join(root, "no-skill") });
    expect((await stat(join(root, ".mcp.json"))).mode & 0o777).toBe(0o664);
  });

  it.skipIf(process.platform === "win32")("keeps who may read a file it changes", async () => {
    const root = await temporaryProject({ ...FIXTURES.react, ".mcp.json": "{}\n" });
    await chmod(join(root, ".mcp.json"), 0o600);
    await runInit({ projectRoot: root, skillSource: join(root, "no-skill") });
    expect(await readFile(join(root, ".mcp.json"), "utf8")).toContain("designplane");
    expect((await stat(join(root, ".mcp.json"))).mode & 0o777).toBe(0o600);
  });

  it("names everything the plugin needs, and no project in the command for a whole Codex home", async () => {
    const root = await temporaryProject(FIXTURES.react);
    const text = (await planInit({ projectRoot: root })).steps.map((step) => step.summary).join("\n");
    expect(text).toMatch(/npm install -D .*@designplane\/cli/);
    expect(text).toMatch(/codex mcp add designplane -- npx -y designplane mcp$/m);
  });

  it("refuses a folder that is not a Vite project", async () => {
    await expect(planInit({ projectRoot: await temporaryProject() })).rejects.toBeInstanceOf(UsageError);
    await expect(planInit({ projectRoot: await temporaryProject({ "package.json": "{}" }) })).rejects.toThrow(/vite\.config/);
  });
});

describe("designplane new", () => {
  it("scaffolds a Svelte project under ~/Designplane without installing anything", async () => {
    const home = await temporaryDirectory("home");
    const result = await runNew({ name: "shop-site", home });
    const directory = join(home, "Designplane", "shop-site");
    expect(result).toMatchObject({ exitCode: 0, data: { name: "shop-site", directory, framework: "svelte", git: true } });
    expect(result.lines.join("\n")).toContain("npm install");

    const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as { name: string; dependencies: Record<string, string>; devDependencies: Record<string, string> };
    expect(manifest.name).toBe("shop-site");
    expect(manifest.dependencies["@iterbar/svelte"]).toBe(`^${TEMPLATE_ITERBAR_VERSION}`);
    expect(Object.keys(manifest.dependencies)).toContain("@21n/fonts");
    expect(Object.keys(manifest.devDependencies)).toEqual(expect.arrayContaining(["@designplane/vite", "@iterbar/vite", "@tailwindcss/vite", "designplane", "svelte", "tailwindcss", "vite"]));
    expect(JSON.stringify(manifest)).not.toContain("__");

    expect(await readFile(join(directory, "vite.config.ts"), "utf8")).toContain("plugins: [tailwindcss(), svelte(), iterbar(), designplane()]");
    expect(await readFile(join(directory, "src/app.css"), "utf8")).toContain("@21n/fonts/styles.css");
    expect(await readFile(join(directory, ".gitignore"), "utf8")).toContain(".designplane/");
    expect(await readFile(join(directory, "src/App.svelte"), "utf8")).toContain("shop-site");
    for (const path of ["src/design/landing/hero.frame.svelte", ".git"]) expect(await exists(join(directory, path)), path).toBe(true);
    for (const path of ["node_modules", "_gitignore"]) expect(await exists(join(directory, path)), path).toBe(false);
  });

  it("scaffolds React into --dir", async () => {
    const cwd = await temporaryDirectory("cwd");
    const result = await runNew({ name: "spa", dir: "apps/spa", cwd, react: true, git: false });
    const directory = join(cwd, "apps/spa");
    expect(result.data).toMatchObject({ directory, framework: "react", git: false });
    expect(await exists(join(directory, "src/design/landing/hero.frame.tsx"))).toBe(true);
    expect(await readFile(join(directory, "vite.config.ts"), "utf8")).toContain("react(), iterbar(), designplane()");
    expect(await exists(join(directory, ".git"))).toBe(false);
  });

  it("refuses bad names and folders that have files", async () => {
    const home = await temporaryDirectory("home");
    for (const name of ["", "../up", "Has Space", "UPPER", "a/b"]) await expect(runNew({ name, home }), name).rejects.toBeInstanceOf(UsageError);
    await mkdir(join(home, "Designplane", "taken"), { recursive: true });
    await writeFile(join(home, "Designplane", "taken", "notes.txt"), "mine");
    await expect(runNew({ name: "taken", home })).rejects.toThrow(/not empty/);
    expect(await readFile(join(home, "Designplane", "taken", "notes.txt"), "utf8")).toBe("mine");
  });
});

describe("designplane check", () => {
  it("passes a project whose frames are settled", async () => {
    const root = await temporaryProject({ "src/design/landing/hero.frame.svelte": "<h1>Hero</h1>\n" });
    expect(await runCheck(root)).toMatchObject({ exitCode: 0, data: { ok: true, problems: [] } });
  });

  it("fails with exit code 1 while a slot is undecided or the app imports a frame", async () => {
    const root = await temporaryProject({
      "src/design/landing/hero.frame.svelte": "<script>\n  import { Variants } from \"@iterbar/svelte\";\n  import A from \"./a.svelte\";\n  import B from \"./b.svelte\";\n</script>\n<Variants slot=\"hero\" variants={{ calm: A, bold: B }} default=\"calm\" />\n",
      "src/main.ts": "import Hero from \"./design/landing/hero.frame.svelte\";\nexport default Hero;\n",
    });
    const result = await runCheck(root);
    expect(result.exitCode).toBe(1);
    expect((result.data as { problems: { code: string }[] }).problems.map((problem) => problem.code).sort()).toEqual(["frame_imported_by_app", "open_variants"]);
    expect(result.lines[0]).toBe("Designplane check found 2 problems:");
  });
});

describe("designplane agents", () => {
  it("lists the built-in agents and what the adapters file adds or why an entry was skipped", async () => {
    const directory = await temporaryDirectory("adapters");
    const file = join(directory, "adapters.json");
    expect(await runAgents({ file })).toEqual({
      exitCode: 0, data: { builtIn: ["claude-code", "codex"], file, problem: null, adapters: [] },
      lines: ["Built in: claude-code, codex", `Adapters file: ${file}`, "No other adapters are configured."],
    });

    await writeFile(file, JSON.stringify({ adapters: [join(directory, "missing.mjs")] }));
    const listed = await runAgents({ file });
    expect(listed.lines).toHaveLength(3);
    expect(listed.lines[2]).toMatch(/^skipped {2}.*missing\.mjs: .*ENOENT/);
    expect(listed.data).toMatchObject({ adapters: [{ status: "skipped", kind: null }] });
  });
});

describe("the dev command of a project", () => {
  it("prefers the configured command, then the dev script with the lockfile's package manager", async () => {
    const root = await temporaryProject({ "package.json": JSON.stringify({ scripts: { dev: "vite" } }) });
    expect(await detectDevCommand(root, ["bun", "dev"])).toEqual(["bun", "dev"]);
    expect(await detectDevCommand(root)).toEqual(["npm", "run", "dev"]);
    await writeFile(join(root, "pnpm-lock.yaml"), "");
    expect(await detectDevCommand(root)).toEqual(["pnpm", "run", "dev"]);
  });

  it("finds none without a dev script", async () => {
    expect(await detectDevCommand(await temporaryProject({ "package.json": JSON.stringify({ scripts: { build: "vite build" } }) }))).toBeNull();
    expect(await detectDevCommand(await temporaryProject())).toBeNull();
  });
});

describe("designplane dev beside what ran before", () => {
  it("refuses to start from the dev server it started itself", async () => {
    const root = await temporaryProject({ "package.json": JSON.stringify({ scripts: { dev: "designplane dev" } }) });
    process.env[DEV_MARKER] = root;
    try {
      await expect(runDev({ projectRoot: root, report: () => undefined, signal: AbortSignal.abort() })).rejects.toThrow(/devCommand/);
    } finally {
      delete process.env[DEV_MARKER];
    }
  });

  it("does not take a daemon.json for a daemon when nothing listens there, also when its process id is in use", async () => {
    const root = await temporaryProject();
    const server = createServer((_request, response) => response.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await mkdir(join(root, ".designplane"));
    await writeFile(join(root, ".designplane/daemon.json"), JSON.stringify({
      host: "127.0.0.1", port, token: "test-token", pid: process.pid, startedAt: new Date().toISOString(), projectRoot: root, devServerOrigin: null, version: "0.0.1",
    }));
    expect(await findDaemon(root)).toMatchObject({ port });
    expect(await answers(`http://127.0.0.1:${port}`)).toBe(true);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    expect(await findDaemon(root)).toBeNull();
    expect(await answers(`http://127.0.0.1:${port}`)).toBe(false);
  });
});
