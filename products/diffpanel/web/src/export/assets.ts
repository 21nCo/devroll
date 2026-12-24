// What the one HTML file carries besides the page itself: the app's styles, the three font weights the app uses as data
// URIs, and the fixed script. Imported as text, so an export needs nothing from the network. The page carries both colour
// schemes and follows the system setting where it is opened, whatever the app's Appearance setting was at export time.
import appCss from "../app.css?inline";
import regular from "@21n/fonts/fonts/TwentyOneNative.woff2?inline";
import medium from "@21n/fonts/fonts/TwentyOneNativeMedium.woff2?inline";
import bold from "@21n/fonts/fonts/TwentyOneNativeBold.woff2?inline";
import script from "./inline-script.js?raw";

const face = (weight: number, source: string) =>
  `@font-face{font-family:"Twenty One Native";font-style:normal;font-weight:${weight};font-display:swap;src:url(${source}) format("woff2")}`;

/** Moves the app's dark rules, which wait for `data-theme="dark"` on the root, under the viewer's system setting. */
export const followSystemScheme = (css: string) =>
  css.replace(/:root\[data-theme=(["']?)dark\1\]([^{}]*\{[^{}]*\})/g, "@media (prefers-color-scheme:dark){:root$2}");

export const STYLES = `${face(400, regular)}\n${face(500, medium)}\n${face(700, bold)}\n${followSystemScheme(appCss)}\nhtml,body{height:auto;overflow:visible}`;
export const SCRIPT: string = script;
