// What the one HTML file carries besides the page itself: the app's styles, the two font weights the app uses as data
// URIs, and the fixed script. Imported as text, so an export needs nothing from the network.
import appCss from "../app.css?inline";
import regular from "@21n/fonts/fonts/TwentyOneNative.woff2?inline";
import medium from "@21n/fonts/fonts/TwentyOneNativeMedium.woff2?inline";
import script from "./inline-script.js?raw";

const face = (weight: number, source: string) =>
  `@font-face{font-family:"Twenty One Native";font-style:normal;font-weight:${weight};font-display:swap;src:url(${source}) format("woff2")}`;

export const STYLES = `${face(400, regular)}\n${face(500, medium)}\n${appCss}\nhtml,body{height:auto;overflow:visible}`;
export const SCRIPT: string = script;
