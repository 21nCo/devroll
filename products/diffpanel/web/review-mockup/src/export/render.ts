// Server-side entry for HTML exports (scripts/export-report.mjs). Same Review model and block renderer as the app.
import { render } from "svelte/server";
import ExportView from "./ExportView.svelte";
import { Review, type Scenario } from "../lib/review.svelte";
import type { ReviewRequest } from "../lib/schema";

export function renderExport(request: ReviewRequest, opts: { scenario: Scenario; exportedAt: string; files: { html: string; json: string } }) {
  const review = new Review(request);
  review.setScenario(opts.scenario);
  const { head, body } = render(ExportView, { props: { review, exportedAt: opts.exportedAt, files: opts.files } });
  return { head, body, decisions: review.decisionsJson() };
}
