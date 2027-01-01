import { render } from "svelte/server";
import { CHART_PICTURES } from "../reports/blocks/chart/pictures";
import { pictureDrawer } from "../reports/blocks/chart/picture";
import { SCRIPT, STYLES } from "./assets";
import { placeScreenshots, zipBundle } from "./bundle";
import ExportView from "./ExportView.svelte";
import { bundleFiles, exportFiles, exportJson, exportScope, type ExportFiles, type ExportForm, type ExportInput } from "./model";
import { PAGE_IMAGES, screenshotBlocks, type PageImages } from "./screenshots/model";
import { screenshotScripts } from "./screenshots/scripts";

export { exportReviewPrefix } from "./model";
export { screenshotForm } from "./bundle";

// The server-side entry of an HTML export (built by vite.export.config.ts): the same report renderer as the app, in
// export mode, rendered to one self-contained page, and the JSON file that holds its source.

export type { ExportFiles, ExportInput };
export { inlineScreenshots } from "./screenshots/inline";

export interface ExportResult extends ExportForm {
  /** The page: styles, fonts and script inlined, and the images too unless it is in a bundle. */
  html: string;
  /** The ZIP file, when the images are over the budget. */
  bundle?: Uint8Array;
  /** The source: the request, the decisions and the report receipts at export time. */
  json: string;
  /** The names to save them under. */
  files: ExportFiles;
}

const escapeText = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function renderExport(input: ExportInput): ExportResult {
  const scope = exportScope(input);
  const { addresses, assets, ...form } = placeScreenshots(input.screenshots);
  const bundled = form.form === "bundle";
  const files = bundled ? bundleFiles(exportFiles(input)) : exportFiles(input);
  const json = exportJson(input);
  const images: PageImages = { screenshots: addresses, carriers: new Map() };
  const { head, body } = render(ExportView, {
    props: { request: input.request, decisions: input.decisions, scope, exportedAt: input.exportedAt, files, bundled },
    context: new Map<unknown, unknown>([[PAGE_IMAGES, images], [CHART_PICTURES, pictureDrawer()]]),
  });
  const viewer = screenshotBlocks(scope).length ? screenshotScripts(addresses) : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<meta name="generator" content="Diffpanel export" />
<title>${escapeText(input.request.title)}</title>
<style>${STYLES}</style>
${head}
</head>
<body>
${body}
${viewer}<script>${SCRIPT}</script>
</body>
</html>
`;
  if (!bundled) return { html, json, files, ...form };
  return { html, json, files, ...form, bundle: zipBundle(html, assets, input.exportedAt) };
}
