import { mountTheme, type MountedTheme } from "@uifn/theme";
import { designplaneThemes } from "./palette";
import type { ThemeMode } from "./appearance";

let mounted: MountedTheme | null = null;

/**
 * Puts the theme's `--uifn-*` variables on the root element and sets `data-theme`. The variables are written through
 * the element's style object, which the daemon's content security policy allows.
 */
export function showTheme(mode: ThemeMode, root: HTMLElement = document.documentElement): void {
  mounted?.unmount();
  mounted = mountTheme(designplaneThemes[mode], { root });
  root.dataset.theme = mode;
}
