import viewer from "virtual:screenshot-viewer";
import { DATA_ID, type InlineScreenshots, type ScreenshotData } from "./model";

/** The data, then the viewer that reads it. The data is JSON, never run, and cannot close its own element. */
export function screenshotScripts({ diffs, stored, problems, bytes }: InlineScreenshots): string {
  const content: ScreenshotData = { diffs, stored, problems, bytes };
  const data = JSON.stringify(content).replaceAll("<", "\\u003c");
  return `<script type="application/json" id="${DATA_ID}">${data}</script>\n<script>${viewer}</script>\n`;
}
