import { createTailwindPreset } from "@uifn/theme-tailwind";

// Tailwind 4 loads this through `@config` in src/app.css. The preset maps UIfn's colour tokens to `uifn-*` colour
// names; it takes no theme selectors because Tailwind 4 accepts only class selectors from a plugin.
export default { presets: [createTailwindPreset({ themeSelectors: [] })] };
