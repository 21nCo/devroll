import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

const run = promisify(execFile);
const tempDir = temporaryDirectories(afterEach);
const packageDir = fileURLToPath(new URL("../..", import.meta.url));
const compiler = /\/node_modules\/typescript\//;
const cliFn = /\/node_modules\/@clifn\/core\//;
const nativeHelper = /(?:\/windows-file\.[cm]?[jt]s$|\/node_modules\/koffi\/|\.node$)/;

async function observeModules(operation: string, args: string[] = []): Promise<string[]> {
  const program = `
    import { once } from "node:events";
    import { createRequire, register } from "node:module";
    import { MessageChannel } from "node:worker_threads";
    import { fileURLToPath } from "node:url";

    const { port1, port2 } = new MessageChannel();
    register("./test/config/record-esm-loads.mjs", import.meta.url, { data: port2, transferList: [port2] });
    ${operation}

    const snapshot = once(port1, "message");
    port1.postMessage("snapshot");
    const [esm] = await snapshot;
    port1.close();
    const commonjs = Object.keys(createRequire(import.meta.url).cache);
    const files = esm.filter(url => url.startsWith("file:")).map(url => fileURLToPath(url));
    process.stdout.write(JSON.stringify([...files, ...commonjs]));
  `;
  const { stdout } = await run(process.execPath, ["--input-type=module", "--eval", program, ...args], {
    cwd: packageDir, env: { ...process.env, NODE_OPTIONS: "" }, timeout: 15_000,
  });
  return (JSON.parse(stdout) as string[]).map((filename) => filename.replaceAll("\\", "/"));
}

it.each([
  ["ports", "ports/index.js"],
  ["processes", "processes/index.js"],
  ["proxy", "proxy/index.js"],
  ["proxy/attach", "proxy/attach.js"],
  ["host-programs", "config/host-programs.js"],
])("loads @devroll/dev/%s without the compiler, CliFn or a native helper", async (subpath, entry) => {
  const modules = await observeModules('await import("@devroll/dev/" + process.argv[1]);', [subpath]);
  expect(modules.some((filename) => filename.endsWith(`/dist/${entry}`))).toBe(true);
  expect(modules.filter((filename) => compiler.test(filename) || cliFn.test(filename) || nativeHelper.test(filename))).toEqual([]);
}, 20_000);

it.each(["json", "ts"] as const)("loads a trusted %s manifest with only the peers needed for its format", async (format) => {
  const root = tempDir("devroll-load-isolation-");
  const configPath = path.join(root, `devfn.config.${format}`);
  const source = JSON.stringify({ version: 1, project: { id: "load-fixture" }, profiles: { default: {} } });
  await writeFile(configPath, format === "json" ? source : `export default ${source} as const;`);

  const modules = await observeModules(`
    import assert from "node:assert/strict";
    import path from "node:path";
    const { loadTrustedDevFnConfig, trustProject } = await import("@devroll/dev/config");
    const [root, configPath] = process.argv.slice(1);
    const stateDir = path.join(root, "state");
    await trustProject(root, configPath, stateDir);
    const { config } = await loadTrustedDevFnConfig({ cwd: root, configPath, stateDir });
    assert.equal(config.project.id, "load-fixture");
  `, [root, configPath]);

  expect(modules.some((filename) => compiler.test(filename))).toBe(format === "ts");
  expect(modules.filter((filename) => cliFn.test(filename) || nativeHelper.test(filename))).toEqual([]);
}, 20_000);
