import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import { resolveConfig } from "vite";
import { expect, it, vi } from "vitest";
import type { ReactBabelOptions } from "../source/index.js";
import { reactCompiles, reactParse } from "./babel.js";

it.each([
  ["babel.config.mjs", "await Promise.resolve(); export default {};", { configFile: true }],
  [".babelrc.mjs", "await Promise.resolve(); export default {};", { babelrc: true }],
  ["babel.config.cjs", "module.exports = {};", { configFile: true }],
] as const)("joins the React Babel pass with %s", async (file, contents, babel) => {
  const root = await mkdtemp(join(tmpdir(), "iterbar-react-babel-"));
  try {
    await symlink(join(import.meta.dirname, "../../node_modules"), join(root, "node_modules"), "dir");
    await writeFile(join(root, "package.json"), "{}");
    await writeFile(join(root, file), contents);

    const visited = vi.fn();
    const failed = vi.fn();
    const compiled = reactCompiles(failed);
    const parse = reactParse(root);
    const config = await resolveConfig({ root, configFile: false, plugins: [react({ babel }), {
      name: "fixture-analysis",
      api: {
        reactBabel(options: ReactBabelOptions, { id }: { id: string }) {
          const code = compiled.codeOf(id);
          if (code === null || !parse?.(code, id, options)) return;
          options.plugins = [...options.plugins, () => ({ visitor: { Program: visited } })];
          compiled.join(id);
        },
      },
    }] }, "build", "production", "production");
    compiled.watch(config.plugins);

    const hook = config.plugins.find(({ name }) => name === "vite:react-babel")?.transform;
    if (!hook) throw new Error("React Babel transform is missing");
    const transform = typeof hook === "function" ? hook : hook.handler;
    const id = join(root, "App.tsx");
    const run = async (code: string) => transform.call({} as ThisParameterType<typeof transform>, code, id);

    await run("export const App = () => <span />;");
    expect(visited).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();

    await expect(run("const =")).rejects.toThrow("Unexpected token");
    expect(visited).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledWith(id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
