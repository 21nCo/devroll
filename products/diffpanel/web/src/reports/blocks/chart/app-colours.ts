import { declarations, topLevelRules } from "../../../theme/tokens";
import { chartColours, type ChartColours } from "./theme";

// For tests: the colours a page computes, without a page.

/** Both schemes from the text of app.css: the light rule, and the dark one over it. */
export function coloursFromCss(css: string): { light: ChartColours; dark: ChartColours } {
  const rules = topLevelRules(css);
  const light = declarations(":root", rules);
  const dark = declarations([":root", ':root[data-theme="dark"]'], rules);
  const reader = (from: Record<string, string>) => (token: string) => {
    const value = from[token];
    if (value === undefined) throw new Error(`app.css has no ${token}`);
    return value;
  };
  return { light: chartColours("light", reader(light)), dark: chartColours("dark", reader(dark)) };
}
