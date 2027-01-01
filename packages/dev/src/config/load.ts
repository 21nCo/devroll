import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { createContext, Script } from "node:vm";

import type TypeScript from "typescript";

import { DevFnConfigError } from "./errors.js";
import { noteProjectFolder } from "./host-programs.js";
import { resolveContainedPath } from "./paths.js";
import { validateDevFnManifest, validateDevFnPolicy } from "./schema.js";
import { defaultStateDir, readTrustedManifest } from "./trust.js";
import type { DevFnConfig, DevFnPolicy } from "./types.js";

const DEVROLL_MANIFESTS = [
  "devroll.config.ts",
  "devroll.config.js",
  "devroll.config.mjs",
  "devroll.config.cjs",
  "devroll.config.json",
] as const;

const LEGACY_MANIFESTS = [
  "devfn.config.ts",
  "devfn.config.js",
  "devfn.config.mjs",
  "devfn.config.cjs",
  "devfn.config.json",
] as const;

export const DEVFN_CONFIG_CANDIDATES = [...DEVROLL_MANIFESTS, ...LEGACY_MANIFESTS] as const;

interface ManifestPathOptions {
  cwd?: string;
  configPath?: string;
  stderr?: (text: string) => void;
  discoverAncestors?: boolean;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function firstManifest(directory: string, candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await exists(path.join(directory, candidate))) return candidate;
  }
}

export async function findDevFnRoot(start = process.cwd()): Promise<string> {
  return (await resolveDevFnManifestPath({ cwd: start })).root;
}

export async function resolveExplicitConfigFolder(file: string): Promise<string> {
  const folder = path.dirname(file);
  try {
    const resolved = await realpath(folder);
    if ((await stat(resolved)).isDirectory()) return resolved;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  throw new DevFnConfigError("DEVFN_CONFIG_NOT_FOUND", `Config file not found: ${file}. The config folder is missing: ${folder}`);
}

export async function resolveDevFnManifestPath(options: ManifestPathOptions = {}): Promise<{ root: string; path: string }> {
  const start = options.cwd ?? process.cwd();
  if (options.configPath) {
    const resolved = path.resolve(start, options.configPath);
    if (!await exists(resolved)) {
      await resolveExplicitConfigFolder(resolved);
      throw new DevFnConfigError("DEVFN_CONFIG_NOT_FOUND", `Config file not found: ${resolved}`);
    }
    return { root: path.dirname(resolved), path: resolved };
  }
  let root = path.resolve(start);
  while (true) {
    const preferred = await firstManifest(root, DEVROLL_MANIFESTS);
    const legacy = await firstManifest(root, LEGACY_MANIFESTS);
    const selected = preferred ?? legacy;
    if (selected) {
      if (preferred && legacy) {
        const warning = `Ignoring ${legacy} because ${preferred} takes precedence in the same directory.\n`;
        if (options.stderr) options.stderr(warning);
        else process.stderr.write(warning);
      }
      return { root, path: path.join(root, selected) };
    }
    const parent = path.dirname(root);
    if (options.discoverAncestors === false || parent === root) {
      throw new DevFnConfigError("DEVFN_CONFIG_NOT_FOUND", `No Devroll manifest found from ${start}.`);
    }
    root = parent;
  }
}

export async function loadDevFnConfig(options: ManifestPathOptions = {}): Promise<{ config: DevFnConfig; path: string; root: string }> {
  const resolved = await resolveDevFnManifestPath(options);
  const root = resolved.root;
  const { loadConfig, ConfigLoaderError } = await import("@clifn/core").catch((cause) => {
    throw new Error("Dev configuration loading requires @clifn/core 0.13.2 or 0.15.0. Install it or use @devroll/cli.", { cause });
  });
  try {
    const loaded = await loadConfig<DevFnConfig>({
      cwd: root,
      configPath: resolved.path,
      candidates: DEVFN_CONFIG_CANDIDATES,
      exportNames: ["config", "devfnConfig"],
      validate: validateDevFnManifest,
    });
    noteProjectFolder(root);
    return { ...loaded, root };
  } catch (error) {
    if (error instanceof DevFnConfigError) throw error;
    if (error instanceof ConfigLoaderError) {
      throw new DevFnConfigError(
        error.code === "CLIFN_CONFIG_NOT_FOUND" ? "DEVFN_CONFIG_NOT_FOUND" : "DEVFN_CONFIG_INVALID",
        error.message,
      );
    }
    throw error;
  }
}

export async function loadTrustedDevFnConfig(options: ManifestPathOptions & { stateDir?: string; signal?: AbortSignal; expectedDigest?: string } = {}): Promise<{ config: DevFnConfig; path: string; root: string }> {
  const loaded = await readTrustedDevFnConfig(options);
  noteProjectFolder(loaded.root);
  return loaded;
}

async function readTrustedDevFnConfig(options: ManifestPathOptions & { stateDir?: string; signal?: AbortSignal; expectedDigest?: string }): Promise<{ config: DevFnConfig; path: string; root: string }> {
  options.signal?.throwIfAborted();
  const resolved = await resolveDevFnManifestPath(options);
  options.signal?.throwIfAborted();
  const snapshot = await readTrustedManifest(resolved.root, resolved.path, options.stateDir ?? defaultStateDir());
  options.signal?.throwIfAborted();
  if (options.expectedDigest !== undefined && snapshot.digest !== options.expectedDigest) {
    throw new Error("DevFn manifest is not trusted for the current source snapshot.");
  }
  const source = snapshot.bytes.toString("utf8");
  if (resolved.path.endsWith(".json")) {
    try { return { config: validateDevFnManifest(JSON.parse(source)), path: resolved.path, root: resolved.root }; }
    catch (error) {
      if (error instanceof DevFnConfigError) throw error;
      throw new DevFnConfigError("DEVFN_CONFIG_INVALID", `Unable to parse trusted JSON manifest ${resolved.path}.`);
    }
  }
  const { default: ts } = await import("typescript").catch((cause) => {
    throw new Error("Executable Dev manifests require TypeScript. Install it or use @devroll/cli.", { cause });
  });
  options.signal?.throwIfAborted();
  if (hasExternalModuleSyntax(ts, source, resolved.path)) {
    throw new DevFnConfigError("DEVFN_CONFIG_INVALID", "Executable DevFn manifests must be self-contained; imports and require() are not permitted.");
  }
  try {
    return { config: validateDevFnManifest(evaluateTrustedManifest(ts, source, resolved.path)), path: resolved.path, root: resolved.root };
  } catch (error) {
    if (error instanceof DevFnConfigError) throw error;
    throw new DevFnConfigError("DEVFN_CONFIG_INVALID", `Unable to evaluate trusted manifest ${resolved.path} in the restricted context.`);
  }
}

function evaluateTrustedManifest(ts: typeof TypeScript, source: string, filename: string): unknown {
  const transpiled = ts.transpileModule(source, {
    fileName: filename,
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: false },
  });
  const diagnostic = transpiled.diagnostics?.find((item) => item.category === ts.DiagnosticCategory.Error);
  if (diagnostic) throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  const context = createContext(Object.create(null), { name: "devfn-trusted-manifest", codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" });
  const serialized = new Script(`(() => { const module = { exports: {} }; const exports = module.exports;\n${transpiled.outputText}\nconst value = module.exports; return JSON.stringify(value?.default ?? value?.config ?? value?.devfnConfig ?? value); })()`, { filename }).runInContext(context, { timeout: 1000 });
  if (typeof serialized !== "string") throw new Error("Trusted manifest did not export a serializable configuration.");
  return JSON.parse(serialized);
}

function hasExternalModuleSyntax(ts: typeof TypeScript, source: string, filename: string): boolean {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let forbidden = false;
  const visit = (node: TypeScript.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isImportTypeNode(node) || (ts.isExportDeclaration(node) && Boolean(node.moduleSpecifier))) forbidden = true;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) forbidden = true;
    if (ts.isPropertyAccessExpression(node) && node.name.text === "require") forbidden = true;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === "require") forbidden = true;
    if (!forbidden) ts.forEachChild(node, visit);
  };
  visit(file);
  return forbidden;
}

export async function loadDevFnPolicy(root: string, configuredPath?: string): Promise<{ policy: DevFnPolicy; path: string } | null> {
  const candidate = configuredPath ?? "devfn.policy.json";
  try {
    const policyPath = await resolveContainedPath(root, candidate, "policy");
    if (!await exists(policyPath)) {
      if (configuredPath) throw new DevFnConfigError("DEVFN_CONFIG_NOT_FOUND", `Configured policy file not found: ${policyPath}.`, "policy");
      return null;
    }
    const raw = await readFile(policyPath, "utf8");
    return { policy: validateDevFnPolicy(JSON.parse(raw)), path: policyPath };
  } catch (error) {
    if (error instanceof DevFnConfigError) throw error;
    throw new DevFnConfigError("DEVFN_CONFIG_INVALID", `Unable to read or parse policy ${candidate}.`);
  }
}
