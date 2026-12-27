import viewer from "virtual:screenshot-viewer";
import { DATA_ID, type InlineScreenshots } from "./model";

/** The data, then the viewer that reads it. The data is JSON, never run, and cannot close its own element. */
export function screenshotScripts(screenshots: InlineScreenshots = { images: {}, diffs: {} }): string {
  const data = JSON.stringify(screenshots).replaceAll("<", "\\u003c");
  return `<script type="application/json" id="${DATA_ID}">${data}</script>\n<script>${viewer}</script>\n`;
}
