import { readFile } from "node:fs/promises";
import { getTheme, themeToVars } from "@uifn/theme";

/**
 * A stylesheet after a `:root` rule with the UiFn tokens it uses, in UiFn's own values. Only those: the colors come from
 * the editor's theme. A token UiFn does not have fails the build.
 */
export function withUifnTokens(css) {
  // The sizes are the same in every UiFn theme.
  const values = themeToVars(getTheme("uifn-light"));
  const names = [...new Set(Array.from(css.matchAll(/var\((--uifn-[\w-]+)/g), ([, name]) => name))];
  const declarations = names.map((name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`UiFn has no token ${name}.`);
    return `  ${name}: ${values[name]};\n`;
  });
  return `:root {\n${declarations.join("")}}\n${css}`;
}

export const uifnTokens = {
  name: "uifn-tokens",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]webview[\\/]styles\.css$/ }, async ({ path }) => ({
      contents: withUifnTokens(await readFile(path, "utf8")),
      loader: "css",
    }));
  },
};
