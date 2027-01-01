import { createThemeFromPalette } from "@uifn/theme/palette";

export const FONT_SANS = '"Twenty One Native", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
export const FONT_MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';

/**
 * The only place colour literals live. Neutral surfaces and one indigo accent, the Devroll look that Iterbar and
 * Diffpanel use; UIfn derives the remaining steps (hover, subtle fills, labels on fills) and checks their contrast.
 */
export const designplaneThemes: ReturnType<typeof createThemeFromPalette> = createThemeFromPalette({
  name: "designplane",
  light: {
    canvas: "#f4f4f2", surface: "#fafaf9", surfaceRaised: "#ffffff", surfaceMuted: "#ececea",
    border: "#e3e2de", borderStrong: "#c9c8c3",
    text: "#171717", textMuted: "#5c5c5c",
    accent: "#4f51c9", accentSoft: "#e9e9fb", accentText: "#3a3ca8",
    danger: "#c8372d", success: "#1f8a52", warning: "#b8791c",
  },
  dark: {
    canvas: "#111113", surface: "#161618", surfaceRaised: "#1b1b1e", surfaceMuted: "#0c0c0e",
    border: "#2a2a2e", borderStrong: "#3f3f45",
    text: "#f4f4f5", textMuted: "#a6a6ad",
    accent: "#9799f5", accentSoft: "#26274a", accentText: "#b9baff",
    danger: "#f0766c", success: "#5cc98d", warning: "#e0a84e",
  },
  foundations: { radius: { sm: "4px", md: "6px", lg: "8px" }, fontFamily: { sans: FONT_SANS, mono: FONT_MONO } },
});
