import { cp, lstat, mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { closingIndex, discoverFrames, loadProjectConfig, resolveFramesDirectory, writeFileAtomic } from "@designplane/core/node";
import { skillDirectory } from "../paths.js";
import { UsageError, type CommandResult } from "./shared.js";

export const PLUGIN_PACKAGE = "@designplane/vite";
export const CLIENT_IMPORT = `import "${PLUGIN_PACKAGE}/client";`;
/** What MCP configs run: the front-door package through npx, so nothing has to be on PATH. */
export const MCP_ENTRY = { command: "npx", args: ["-y", "designplane", "mcp"] } as const;

const VITE_CONFIG_NAMES = ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"];
const PLUGIN_IMPORT = `import { designplane } from "${PLUGIN_PACKAGE}";`;

export type InitFramework = "sveltekit" | "svelte" | "react";

export interface InitStep {
  /** `write` changes a file, `skip` found nothing to do, `manual` is something the person has to do. */
  readonly kind: "write" | "skip" | "manual";
  /** Project-relative path, when the step concerns a file. */
  readonly path: string | null;
  readonly summary: string;
  /** New content of `path` for a `write` step. */
  readonly content?: string;
  /** A folder to copy to `path` instead of writing content. */
  readonly copyFrom?: string;
}

export interface InitOptions {
  readonly projectRoot: string;
  readonly dryRun?: boolean;
  /** The skill folder to install; defaults to the one bundled with this package. */
  readonly skillSource?: string;
}

async function read(path: string): Promise<string | null> {
  return readFile(path, "utf8").catch(() => null);
}

/**
 * Adds the plugin to a Vite config by editing its text: an import after the last top-level import, and
 * `designplane()` at the end of the one `plugins: [...]` array. Returns null when the config does not have that
 * shape, so the caller can ask for the edit to be made by hand instead of guessing.
 */
export function addPluginToViteConfig(source: string): string | null {
  const arrays = [...source.matchAll(/\bplugins\s*:\s*\[/g)];
  const [found] = arrays;
  if (arrays.length !== 1 || !found) return null;
  // `plugins` written as shorthand is the config's own list; the array found belongs to something else.
  if (/[{,]\s*plugins\s*[,}]/.test(source)) return null;
  const open = (found.index ?? 0) + found[0].length - 1;
  const end = closingIndex(source, open);
  if (end === -1) return null;
  const close = end - 1;
  const inside = source.slice(open + 1, close);
  // A comma or an entry could end up inside a comment.
  if (/\/[/*]/.test(inside)) return null;
  const trimmed = inside.trimEnd();
  let entry: string;
  if (trimmed.trim() === "") {
    entry = "designplane()";
  } else if (inside.includes("\n")) {
    const indent = /\n([ \t]*)\S[^\n]*$/.exec(trimmed)?.[1] ?? "    ";
    entry = `${trimmed.endsWith(",") ? "" : ","}\n${indent}designplane(),`;
  } else {
    entry = `${trimmed.endsWith(",") ? " " : ", "}designplane()`;
  }
  const withPlugin = source.slice(0, open + 1) + trimmed + entry + inside.slice(trimmed.length) + source.slice(close);

  const imports = [...withPlugin.matchAll(/^import\s[^;]*?["'][ \t]*;?[ \t]*$/gm)];
  const last = imports.at(-1);
  if (!last) return `${PLUGIN_IMPORT}\n${withPlugin}`;
  const at = (last.index ?? 0) + last[0].length;
  return `${withPlugin.slice(0, at)}\n${PLUGIN_IMPORT}${withPlugin.slice(at)}`;
}

function sampleFrame(framework: InitFramework): { path: string; content: string } {
  if (framework === "react") {
    return {
      path: "landing/hero.frame.tsx",
      content: `export default function Hero() {\n  return (\n    <section style={{ padding: "5rem 1.5rem" }}>\n      <h1>A sample frame</h1>\n      <p>This file is a tile on the Designplane canvas. Replace it with your own design.</p>\n    </section>\n  );\n}\n`,
    };
  }
  return {
    path: "landing/hero.frame.svelte",
    content: `<section style="padding: 5rem 1.5rem">\n  <h1>A sample frame</h1>\n  <p>This file is a tile on the Designplane canvas. Replace it with your own design.</p>\n</section>\n`,
  };
}

function detectFramework(manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }, viteConfig: string): InitFramework {
  const packages = { ...manifest.dependencies, ...manifest.devDependencies };
  if (packages["@sveltejs/kit"] !== undefined || /\bsveltekit\s*\(/.test(viteConfig)) return "sveltekit";
  if (packages.svelte !== undefined || packages["@sveltejs/vite-plugin-svelte"] !== undefined) return "svelte";
  return "react";
}

function ignores(gitignore: string): boolean {
  return gitignore.split("\n").some((line) => /^\/?\.designplane\/?$/.test(line.trim()));
}

/** Works out what `designplane init` would do in a project, without changing anything. */
export async function planInit(options: InitOptions): Promise<{ framework: InitFramework; steps: InitStep[] }> {
  const root = options.projectRoot;
  const manifestText = await read(join(root, "package.json"));
  if (manifestText === null) throw new UsageError(`${root} has no package.json. Run designplane init in a Vite project, or create one with designplane new.`);
  let manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    manifest = JSON.parse(manifestText) as typeof manifest;
  } catch {
    throw new UsageError(`${join(root, "package.json")} is not valid JSON.`);
  }
  let configName: string | undefined;
  let viteConfig = "";
  for (const name of VITE_CONFIG_NAMES) {
    const text = await read(join(root, name));
    if (text !== null) {
      configName = name;
      viteConfig = text;
      break;
    }
  }
  if (configName === undefined) throw new UsageError(`${root} has no vite.config file. Designplane needs a Vite project.`);
  const framework = detectFramework(manifest, viteConfig);
  const steps: InitStep[] = [];
  const installed = { ...manifest.dependencies, ...manifest.devDependencies };

  const missing = [PLUGIN_PACKAGE, "@designplane/cli", "designplane"].filter((name) => installed[name] === undefined);
  if (missing.length > 0) {
    steps.push({ kind: "manual", path: "package.json", summary: `Install the packages yourself (init installs nothing): npm install -D ${missing.join(" ")}` });
  }

  if (viteConfig.includes(PLUGIN_PACKAGE)) {
    steps.push({ kind: "skip", path: configName, summary: "The Vite config already uses the Designplane plugin." });
  } else {
    const edited = addPluginToViteConfig(viteConfig);
    steps.push(edited === null
      ? { kind: "manual", path: configName, summary: `The shape of ${configName} was not recognised. Add the plugin by hand:\n      ${PLUGIN_IMPORT}\n      and put designplane() in the config's plugins array.` }
      : { kind: "write", path: configName, summary: "Add the designplane() plugin to the Vite config.", content: edited });
  }

  const framesDirectory = resolveFramesDirectory(await loadProjectConfig(root));
  if ((await discoverFrames(root, framesDirectory)).length > 0) {
    steps.push({ kind: "skip", path: framesDirectory, summary: "The frames directory already has frames." });
  } else {
    const sample = sampleFrame(framework);
    steps.push({ kind: "write", path: `${framesDirectory}/${sample.path}`, summary: "Create the frames directory with a sample frame.", content: sample.content });
  }

  if (framework === "sveltekit") {
    const hooksPath = (await read(join(root, "src/hooks.client.js"))) !== null ? "src/hooks.client.js" : "src/hooks.client.ts";
    const hooks = (await read(join(root, hooksPath))) ?? "";
    steps.push(hooks.includes(`${PLUGIN_PACKAGE}/client`)
      ? { kind: "skip", path: hooksPath, summary: "The client hooks already load the Designplane tile runtime." }
      : { kind: "write", path: hooksPath, summary: "Load the tile runtime in app pages, so real routes can be shown as tiles.", content: `${CLIENT_IMPORT}\n${hooks}` });
  }

  const gitignore = (await read(join(root, ".gitignore"))) ?? "";
  steps.push(ignores(gitignore)
    ? { kind: "skip", path: ".gitignore", summary: ".designplane/ is already ignored." }
    : { kind: "write", path: ".gitignore", summary: "Ignore .designplane/ (local state, never committed).", content: `${gitignore}${gitignore === "" || gitignore.endsWith("\n") ? "" : "\n"}.designplane/\n` });

  const mcpText = await read(join(root, ".mcp.json"));
  /** Whether the file, or a folder it is in, is a link. */
  const linked = async (path: string): Promise<boolean> => {
    for (let at = path; at !== "."; at = dirname(at)) {
      if (await lstat(join(root, at)).then((found) => found.isSymbolicLink(), () => false)) return true;
    }
    return false;
  };
  let mcp: { mcpServers?: Record<string, unknown> } | null = {};
  if (mcpText !== null) {
    try {
      const parsed: unknown = JSON.parse(mcpText);
      mcp = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as typeof mcp : null;
    } catch {
      mcp = null;
    }
  }
  if (mcp === null) {
    steps.push({ kind: "manual", path: ".mcp.json", summary: `.mcp.json could not be read as JSON. Add this server by hand: "designplane": ${JSON.stringify(MCP_ENTRY)}` });
  } else if (mcp.mcpServers?.designplane !== undefined) {
    steps.push({ kind: "skip", path: ".mcp.json", summary: "Claude Code already has a designplane MCP server for this project." });
  } else if (await linked(".mcp.json")) {
    steps.push({ kind: "manual", path: ".mcp.json", summary: `.mcp.json is a link to a file other projects may share. Add this server by hand: "designplane": ${JSON.stringify(MCP_ENTRY)}` });
  } else {
    const next = { ...mcp, mcpServers: { ...mcp.mcpServers, designplane: MCP_ENTRY } };
    steps.push({ kind: "write", path: ".mcp.json", summary: "Register the designplane MCP server for Claude Code in this project.", content: `${JSON.stringify(next, null, 2)}\n` });
  }

  const skillSource = options.skillSource ?? skillDirectory;
  const skillTarget = ".claude/skills/designplane";
  if ((await read(join(root, skillTarget, "SKILL.md"))) !== null) {
    steps.push({ kind: "skip", path: skillTarget, summary: "The designplane skill is already installed for Claude Code." });
  } else if (await stat(join(skillSource, "SKILL.md")).then(() => true, () => false)) {
    steps.push({ kind: "write", path: skillTarget, summary: "Install the designplane agent skill for Claude Code.", copyFrom: skillSource });
  }

  for (const [index, step] of steps.entries()) {
    if (step.kind !== "write" || step.path === null || step.content === undefined || !(await linked(step.path))) continue;
    steps[index] = { kind: "manual", path: step.path, summary: `${step.path} is a link, or in a linked folder, that other projects may share, so it is left to you. ${step.summary}` };
  }

  steps.push({ kind: "manual", path: null, summary: `For Codex, register the server once per Codex home:\n      codex mcp add designplane -- npx -y designplane mcp` });
  return { framework, steps };
}

/** `designplane init`: sets an existing Vite project up for Designplane. `--dry-run` prints the plan only. */
export async function runInit(options: InitOptions): Promise<CommandResult> {
  const { framework, steps } = await planInit(options);
  const dryRun = options.dryRun === true;
  if (!dryRun) {
    for (const step of steps) {
      if (step.kind !== "write" || step.path === null) continue;
      const target = join(options.projectRoot, step.path);
      await mkdir(dirname(target), { recursive: true });
      if (step.copyFrom !== undefined) await cp(step.copyFrom, target, { recursive: true });
      else if (step.content !== undefined) {
        // A file that is replaced keeps who may read it.
        const mode = await stat(target).then((found) => found.mode & 0o777, () => undefined);
        await writeFileAtomic(target, step.content, mode === undefined ? {} : { mode });
      }
    }
  }
  const label = { write: dryRun ? "would write" : "wrote", skip: "ok", manual: "to do" } as const;
  return {
    exitCode: 0,
    data: { framework, dryRun, steps: steps.map((step) => ({ kind: step.kind, path: step.path, summary: step.summary })) },
    lines: [
      `${dryRun ? "Plan for" : "Set up"} Designplane in ${options.projectRoot} (${framework}):`,
      ...steps.map((step) => `  [${label[step.kind]}] ${step.path ? `${step.path}: ` : ""}${step.summary}`),
      "",
      dryRun ? "Nothing was changed. Run without --dry-run to apply." : "Next: start your dev server (or run `designplane dev`) and open the canvas URL it prints.",
    ],
  };
}
