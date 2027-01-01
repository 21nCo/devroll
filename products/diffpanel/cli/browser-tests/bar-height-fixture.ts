const bar = (id: string, title: string, count: number, label: (index: number) => string) => ({
  type: "chart", kind: "bar", id, title,
  series: Array.from({ length: count }, (_, index) => ({ label: label(index + 1), value: 1 + index % 19 })),
});

export const crowdedBars = bar("crowded", "200 long names", 200, (index) =>
  `Milestone ${index} with support for importing notebooks with attachments from older archives`);
export const responsiveBars = bar("responsive", "Release progress", 120, (index) => `Release ${index}`);
export const pathBars = {
  type: "chart", kind: "bar", id: "path", title: "A path as a bar name",
  series: [{ label: "products/diffpanel/web/src/reports/blocks/chart/ChartCanvas.svelte", value: 5, link: { url: "https://example.com/path" } }, { label: "Another name", value: 3 }],
};
export const barHeightReport = "bar-height";
export const barHeightRequest = {
  schema: "diffpanel.review/1", reviewId: "bar-height-fixture", revision: 1, title: "Chart sizing", ask: "Read.",
  requestedBy: { agent: "sample-agent" }, createdAt: "2026-12-31T09:00:00.000Z", groups: [],
  items: [{
    id: barHeightReport, type: "report", title: "Chart sizing", summary: "Test bar chart heights.",
    report: { source: "Sample sizing", blocks: [pathBars, { type: "text", text: "Text below the path chart" }, crowdedBars, responsiveBars] },
  }],
};
